/**
 * Infinispan module.
 * @module
 */

'use strict';

(function() {

  var _ = require('underscore');
  var util = require('util');

  var f = require('./functional');
  var codec = require('./codec');
  var u = require('./utils');
  var uri = require('./uri');
  var protocols = require('./protocols');
  var io = require('./io');
  var listeners = require('./listeners');
  var nearCacheFactory = require('./near-cache');
  var tx = require('./transaction');

  var Client = function(addrs, clientOpts) {
    var logger = u.logger('client');

    /**
     * Resolves the protocol implementation for a given version string.
     * @param {string} version Protocol version (e.g. '2.9', '3.0').
     * @returns {Object} Protocol instance for the specified version.
     */
    function protocolResolver(version) {
      if (version === 'auto') {
        logger.debugf('Using protocol auto-negotiation (starting with %s)', protocols.VERSION_ORDER[0]);
        return protocols.resolve(protocols.VERSION_ORDER[0], clientOpts);
      }
      logger.debugf('Using protocol version: %s', version);
      return protocols.resolve(version, clientOpts);
    }

    var p = protocolResolver(clientOpts['version']);
    var listen = listeners(p);
    var nc = clientOpts.nearCache ? nearCacheFactory(clientOpts.nearCache.maxEntries) : null;
    var txCtx = null;

    var TINY = 16, SMALL = 32, MEDIUM = 64, BIG = 128;

    var transport = io(addrs, p, clientOpts, listen);
    var events = ['create', 'modify', 'remove', 'expiry'];
    Object.freeze(events);

    /**
     * Sends a request with header and body, returning a promise for the decoded response.
     * @param {Object} ctx Request context with buffer and id.
     * @param {number} op Operation code.
     * @param {Function} body Body encoder function.
     * @param {Function} decoder Response decoder function.
     * @param {Object} [opts] Optional operation options.
     * @returns {Promise} Promise resolved with the decoded response.
     */
    function future(ctx, op, body, decoder, opts) {
      f.actions(p.stepsHeaderBody(ctx, op, body, opts), codec.bytesEncoded)(ctx);
      return transport.writeCommand(ctx, decoder);
    }

    /**
     * Sends a header-only request and decodes the response.
     * @param {Object} ctx Request context with buffer and id.
     * @param {number} op Operation code.
     * @param {Function} decoder Response decoder function.
     * @param {Object} [opts] Optional operation options.
     * @returns {Promise} Promise resolved with the decoded response.
     */
    function futureDecodeOnly(ctx, op, decoder, opts) {
      f.actions(p.stepsHeader(ctx, op, opts), codec.bytesEncoded)(ctx);
      return transport.writeCommand(ctx, decoder);
    }

    /**
     * Sends a header-only request with no decoder.
     * @param {Object} ctx Request context with buffer and id.
     * @param {number} op Operation code.
     * @returns {Promise} Promise resolved when the operation completes.
     */
    function futureEmpty(ctx, op) {
      f.actions(p.stepsHeader(ctx, op), codec.bytesEncoded)(ctx);
      return transport.writeCommand(ctx);
    }

    /**
     * Sends a key-routed request with body, using consistent hashing for server selection.
     * @param {Object} ctx Request context with buffer and id.
     * @param {number} op Operation code.
     * @param {string|Object} key Key used for routing.
     * @param {Function} body Body encoder function.
     * @param {Function} decoder Response decoder function.
     * @param {Object} [opts] Optional operation options.
     * @returns {Promise} Promise resolved with the decoded response.
     */
    function futureKey(ctx, op, key, body, decoder, opts) {
      f.actions(p.stepsHeaderBody(ctx, op, body, opts), codec.bytesEncoded)(ctx);
      return transport.writeKeyCommand(ctx, key, decoder);
    }

    /**
     * Sends a request pinned to a specific connection.
     * @param {Object} ctx Request context with buffer and id.
     * @param {number} op Operation code.
     * @param {Function} body Body encoder function.
     * @param {Function} decoder Response decoder function.
     * @param {Object} conn Connection to pin the request to.
     * @returns {Promise} Promise resolved with the decoded response.
     */
    function futurePinned(ctx, op, body, decoder, conn) {
      f.actions(p.stepsHeaderBody(ctx, op, body), codec.bytesEncoded)(ctx);
      return transport.writeCommandPinned(ctx, decoder, conn);
    }

    /**
     * Sends a script execution request and post-processes nulls in the response.
     * @param {Object} ctx Request context with buffer and id.
     * @param {number} op Operation code.
     * @param {Function} body Body encoder function.
     * @param {Function} decoder Response decoder function.
     * @param {Object} [opts] Optional operation options.
     * @returns {Promise<string>} Promise resolved with the execution result.
     */
    function futureExec(ctx, op, body, decoder, opts) {
      f.actions(p.stepsHeaderBody(ctx, op, body, opts), codec.bytesEncoded)(ctx);
      var resultPromise = transport.writeCommand(ctx, decoder);
      return resultPromise.then(function(result) {
        var skipNull = result.replace(/null/g, '\"\"');
        logger.debugf(
          'Replace, if needed, null values for empty strings: original=%s, replaced=%s'
          , result, skipNull
        );
        return skipNull;
      });
    }

    /**
     * Checks whether the given event name is a supported listener event.
     * @param {string} event Event name to check.
     * @returns {boolean} True if the event is supported.
     */
    function isEventDefined(event) {
      var exists = false;
      var eventLowerCase = event.toLowerCase();

      for (var i = 0; i < events.length; i++) {
        if (events[i] === eventLowerCase) {
          exists = true;
          break;
        }
      }

      return exists;
    }

    /**
     * Iterator instance returned by completed promise from Client.iterator() calls.
     *
     * @param {String} iterId Iterator identifier.
     * @param {Object} conn Connection instance.
     * @returns {Object} Iterator instance with close and next methods.
     * @constructs Iterator
     * @since 0.3
     */
    function iterator(iterId, conn) {
      var nextElems = [];
      var done = false;

      /**
       * Returns a promise fulfilled with the next cached entry.
       * @returns {Promise<Object>} Promise with the next entry and done status.
       */
      function nextPromise() {
        var kv = nextElems.pop();
        return new Promise(function (fulfill, reject) {
          fulfill(f.merge({done: done}, kv));
        });
      }

      /**
       * Returns a promise indicating iteration is complete.
       * @returns {Promise<Object>} Promise with done set to true.
       */
      function donePromise() {
        return new Promise(function (fulfill, reject) {
          fulfill({done: done});
        });
      }

      return {
        /**
         * Iterator next object returned from completed Iterator.next() calls.
         *
         * @typedef {Object} IteratorNext
         * @property {?(String|Object)} key -
         * If iteration not done, entry's key, otherwise undefined.
         * @property {?(String|Object)} value -
         * If iteration not done, entry's value, otherwise undefined.
         * @property {Boolean} done -
         * Indicates whether iteration has been completed.
         * When true, key and value will be undefined.
         * When false, key and value will be non-null.
         * @since 0.3
         */
        /**
         * Returns the next entry being iterated over.
         *
         * @returns {Promise.<IteratorNext>}
         * It returns a Promise which will be completed with an instance that
         * provides the next element.
         * @memberof Iterator#
         * @since 0.3
         */
        next: function() {
          if (done) {
            logger.tracef('Iterator(iteratorId=%s) already exhausted', iterId);
            return donePromise();
          } else if (_.isEmpty(nextElems)) {
            var ctx = transport.context(SMALL);
            logger.tracef(
                'Invoke iterator.next(msgId=%d,iteratorId=%s) on %s'
                , ctx.id, iterId, conn.toString()
            );
            var remote = futurePinned(ctx, 0x33, p.encodeIterId(iterId), p.decodeNextEntries(), conn);
            return remote.then(function(entries) {
              if (_.isEmpty(entries)) {
                done = true;
                return donePromise();
              } else {
                _.each(entries, function(entry) {
                  nextElems.push(entry);
                });
                return nextPromise();
              }
            });
          }
          logger.tracef('Return next from locally cached entries for iterator(iteratorId=%s)', iterId);
          return nextPromise();
        },
        /**
         * Close the iteration.
         *
         * @returns {Promise}
         * A Promise which will be completed once the iteration has been closed.
         * @memberof Iterator#
         * @since 0.3
         */
        close: function() {
          var ctx = transport.context(SMALL);
          logger.debugf('Invoke iterator.close(msgId=%d,iteratorId=%s) on %s', ctx.id, iterId, conn.toString());
          return futurePinned(
              ctx, 0x35, p.encodeIterId(iterId), p.complete(p.hasSuccess), conn);
        }
      };
    }

    return {
      connect: function() {
        // TODO: Avoid user calling connect by checking if connected
        var client = this;
        return transport.connect()
            .then(function() {
              if (clientOpts.version === 'auto') {
                var negotiatedProtocol = transport.getProtocol();
                p = negotiatedProtocol;
                listen.setProtocol(negotiatedProtocol);
                logger.debugf('Negotiated protocol version: %s', p.getVersionString());
              }
            })
            .then(function() {
              if (nc) {
                var invalidate = function(key) { nc.remove(key); };
                return client.addListener('create', invalidate)
                    .then(function(listenerId) {
                      return client.addListener('modify', invalidate, {listenerId: listenerId});
                    })
                    .then(function(listenerId) {
                      return client.addListener('remove', invalidate, {listenerId: listenerId});
                    })
                    .then(function(listenerId) {
                      return client.addListener('expiry', invalidate, {listenerId: listenerId});
                    });
              }
            })
            .then(function() {
              logger.debugf('Started Infinispan %s', client);
              return client; // return client
            }).catch(function(error){
              logger.error(error);
              transport.disconnect();
              throw error;
            });
      },

      /**
       * Disconnect client from backend server(s).
       *
       * @returns {Promise<void>}
       * A promise that will be completed once client has
       * completed disconnection from server(s).
       * @memberof Client#
       * @since 0.3
       */
      disconnect: function() {
        if (nc) nc.clear();
        return transport.disconnect();
      },
      /**
       * Returns the active protocol version string (e.g. '3.1', '4.1').
       * When using auto-negotiation, this reflects the negotiated version.
       *
       * @returns {string} Protocol version string.
       * @memberof Client#
       */
      getProtocolVersion: function() {
        return p.getVersionString();
      },
      /**
       * Get the value associated with the given key parameter.
       *
       * @param {(String|Object)} k Key to retrieve.
       * @returns {Promise.<?String>}
       * A promise that will be completed with the value associated with
       * the key, or undefined if the value is not present.
       * @memberof Client#
       * @since 0.3
       */
      get: function(k) {
        if (txCtx) {
          var local = txCtx.getLocalValue(k);
          if (local.found) return Promise.resolve(local.value);
          var ctx = transport.context(SMALL);
          logger.debugf('Invoke transactional get(msgId=%d,key=%s)', ctx.id, u.str(k));
          var decoder = p.decodeWithMeta();
          return futureKey(ctx, 0x1B, k, p.encodeKey(k), decoder).then(function(meta) {
            txCtx.trackRead(k, meta);
            return meta ? meta.value : undefined;
          });
        }
        if (nc) {
          var cached = nc.get(k);
          if (cached !== undefined) {
            return Promise.resolve(cached);
          }
        }
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke get(msgId=%d,key=%s)', ctx.id, u.str(k));
        var decoder = p.decodeValue();
        var result = futureKey(ctx, 0x03, k, p.encodeKey(k), decoder);
        if (nc) {
          return result.then(function(value) {
            if (value !== undefined) {
              nc.put(k, value);
            }
            return value;
          });
        }
        return result;
      },
      /**
       * Query the server with the given queryString.
       *
       * @param {Object} q Query to retrieve.
       * @returns {Promise.<Object[]>}
       * A promise that will be completed with the array of values associated with
       * the query, or empty array if no values match the query.
       * @memberof Client#
       * @since 1.3
       */
      query: function(q) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke query(msgId=%d,query=%s)', ctx.id, u.str(q));
        var decoder = p.decodeQuery();
        f.actions(p.stepsHeaderBody(ctx, 0x1F, p.encodeQuery(q)), codec.bytesEncoded)(ctx);
        return transport.writeCommand(ctx, decoder);
      },
      /**
       * Check whether the given key is present.
       *
       * @param {(String|Object)} k Key to check for presence.
       * @returns {Promise.<boolean>}
       * A promise that will be completed with true if there is a value
       * associated with the key, or false otherwise.
       * @memberof Client#
       * @since 0.3
       */
      containsKey: function(k) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke containsKey(msgId=%d,key=%s)', ctx.id, u.str(k));
        return futureKey(ctx, 0x0F, k, p.encodeKey(k), p.complete(p.hasSuccess));
      },
      /**
       * Metadata value.
       *
       * @typedef {Object} MetadataValue
       * @property {(String|Object)} value - Value associated with the key
       * @property {Buffer} version - Version of the value as a byte buffer.
       * @property {Number} lifespan - Lifespan of entry, defined in seconds.
       * If the entry is immortal, it would be -1.
       * @property {Number} maxIdle - Max idle time of entry, defined in seconds.
       * If the entry is no transient, it would be -1.
       * @since 0.3
       */
      /**
       * Get the value and metadata associated with the given key parameter.
       *
       * @param {(String|Object)} k Key to retrieve.
       * @returns {Promise.<?MetadataValue>}
       * A promise that will be completed with the value and metadata
       * associated with the key, or undefined if the value is not present.
       * @memberof Client#
       * @since 0.3
       */
      getWithMetadata: function(k) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke getWithMetadata(msgId=%d,key=%s)', ctx.id, u.str(k));
        var decoder = p.decodeWithMeta();
        var result = futureKey(ctx, 0x1B, k, p.encodeKey(k), decoder);
        if (nc) {
          return result.then(function(meta) {
            if (meta !== undefined) {
              nc.put(k, meta.value);
            }
            return meta;
          });
        }
        return result;
      },
      /**
       * Get the value and metadata associated with the given key without
       * affecting its expiration or eviction lifecycle.
       * Unlike {@link Client#getWithMetadata}, this does not reset the
       * max-idle timer nor update the eviction access order, making it
       * suitable for inspecting a value while letting the entry expire
       * naturally. Entries that have already exceeded their idle time but
       * were not yet reaped may still be returned; evicted entries are not.
       * Requires Infinispan server 16.3+.
       *
       * @param {(String|Object)} k Key to retrieve.
       * @returns {Promise.<?MetadataValue>}
       * A promise that will be completed with the value and metadata
       * associated with the key, or undefined if the value is not present.
       * @memberof Client#
       * @since 0.16.3
       */
      peek: function(k) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke peek(msgId=%d,key=%s)', ctx.id, u.str(k));
        var decoder = p.decodeWithMeta();
        return futureKey(ctx, 0x1B, k, p.encodeKey(k), decoder, {flags: protocols.FLAGS.PEEK});
      },
      /**
       * A String formatted to specify duration unit information.
       * Duration unit is formed of two elements, the first is the number of
       * units, and the second is the unit itself: 's' for seconds, 'ms' for
       * milliseconds, 'ns' for nanoseconds, 'μs' for microseconds, 'm' for
       * minutes, 'h' for hours and 'd' for days.
       * So, for example: '1s' would be one second, '5h' five hours...etc.
       *
       * @typedef {String} DurationUnit
       * @since 0.3
       */
      /**
       * Store options defines a set of optional parameters that can be
       * passed when storing data.
       *
       * @typedef {Object} StoreOptions
       * @property {Boolean} previous - Indicates whether previous value
       * should be returned. If no previous value exists, it would return
       * undefined.
       * @property {DurationUnit} lifespan -
       * Lifespan for the stored entry.
       * @property {DurationUnit} maxIdle -
       * Max idle time for the stored entry.
       * @property {Number} flags - Bitwise OR of Hot Rod flags
       * (e.g. infinispan.flags.SKIP_CACHE_LOAD | infinispan.flags.SKIP_INDEXING).
       * @since 0.3
       */
      /**
       * Associates the specified value with the given key.
       *
       * @param {(String|Object)} k Key with which the specified value is to be associated.
       * @param {(String|Object)} v Value to be associated with the specified key.
       * @param {StoreOptions=} opts Optional store options.
       * @returns {Promise.<?(String|Object)>}
       * A promise that will be completed with undefined unless 'previous'
       * option has been enabled and a previous value exists, in which case it
       * would return the previous value.
       * @memberof Client#
       * @since 0.3
       */
      put: function(k, v, opts) {
        if (txCtx) {
          logger.debugf('Transactional put(key=%s)', u.str(k));
          txCtx.trackPut(k, v);
          return Promise.resolve(undefined);
        }
        if (nc) nc.remove(k);
        var ctx = transport.context(MEDIUM);
        logger.debugl(function() { return ['Invoke put(msgId=%d,key=%s,value=%s,opts=%s)',
                                           ctx.id, u.str(k), u.str(v), u.str(opts)]; });
        var decoder = p.decodePrevOrElse(opts, p.hasSuccess, p.complete(_.constant(undefined)));
        return futureKey(ctx, 0x01, k, p.encodeKeyValue(k, v), decoder, opts);
      },
      /**
       * Remove options defines a set of optional parameters that can be
       * passed when removing data.
       *
       * @typedef {Object} RemoveOptions
       * @property {Boolean} previous - Indicates whether previous value
       * should be returned. If no previous value exists, it would return
       * undefined.
       * @since 0.3
       */
      /**
       * Removes the mapping for a key if it is present.
       *
       * @param {(String|Object)} k Key whose mapping is to be removed.
       * @param {RemoveOptions=} opts Optional remove options.
       * @returns {Promise.<(Boolean|String|Object)>}
       * A promise that will be completed with true if the mapping was removed,
       * or false if the key did not exist.
       * If the 'previous' option is enabled, it returns the value
       * before removal or undefined if the key did not exist.
       * @memberof Client#
       * @since 0.3
       */
      remove: function(k, opts) {
        if (txCtx) {
          logger.debugf('Transactional remove(key=%s)', u.str(k));
          txCtx.trackRemove(k);
          return Promise.resolve(true);
        }
        if (nc) nc.remove(k);
        var ctx = transport.context(SMALL);
        logger.debugl(function() {return ['Invoke remove(msgId=%d,key=%s,opts=%s)',
                                          ctx.id, u.str(k), JSON.stringify(opts)]; });
        var decoder = p.decodePrevOrElse(opts, p.hasSuccess, p.complete(p.hasSuccess));
        return futureKey(ctx, 0x0B, k, p.encodeKey(k), decoder, opts);
      },
      /**
       * Conditional store operation that associates the key with the given
       * value if the specified key is not already associated with a value.
       *
       * @param {(String|Object)} k Key with which the specified value is to be associated.
       * @param {(String|Object)} v Value to be associated with the specified key.
       * @param {StoreOptions=} opts Optional store options.
       * @returns {Promise.<(Boolean|String|Object)>}
       * A promise that will be completed with true if the mapping was stored,
       * or false if the key is already present.
       * If the 'previous' option is enabled, it returns the existing value
       * or undefined if the key does not exist.
       * @memberof Client#
       * @since 0.3
       */
      putIfAbsent: function(k, v, opts) {
        if (nc) nc.remove(k);
        var ctx = transport.context(MEDIUM);
        logger.debugl(function() {return ['Invoke putIfAbsent(msgId=%d,key=%s,value=%s,opts=%s)',
                                          ctx.id, u.str(k), u.str(v), JSON.stringify(opts)]; });
        var decoder = p.decodePrevOrElse(opts, p.hasNotExecuted, p.complete(p.hasSuccess));
        return futureKey(ctx, 0x05, k, p.encodeKeyValue(k, v), decoder, opts);
      },
      /**
       * Conditional store operation that replaces the entry for a key only
       * if currently mapped to a given value.
       *
       * @param {(String|Object)} k Key with which the specified value is associated.
       * @param {(String|Object)} v Value expected to be associated with the specified key.
       * @param {StoreOptions=} opts Optional store options.
       * @returns {Promise.<(Boolean|String|Object)>}
       * A promise that will be completed with true if the mapping was replaced,
       * or false if the key does not exist.
       * If the 'previous' option is enabled, it returns the value that was
       * replaced or undefined if the key did not exist.
       * @memberof Client#
       * @since 0.3
       */
      replace: function(k, v, opts) {
        if (nc) nc.remove(k);
        var ctx = transport.context(MEDIUM);
        logger.debugl(function() { return ['Invoke replace(msgId=%d,key=%s,value=%s,opts=%s)',
                                           ctx.id, u.str(k), u.str(v), JSON.stringify(opts)]; });
        var decoder = p.decodePrevOrElse(opts, p.hasPrevious, p.complete(p.hasSuccess));
        return futureKey(ctx, 0x07, k, p.encodeKeyValue(k, v), decoder, opts);
      },
      /**
       * Replaces the given value only if its version matches the supplied
       * version.
       *
       * @param {(String|Object)} k Key with which the specified value is associated.
       * @param {(String|Object)} v Value expected to be associated with the specified key.
       * @param {Buffer} version binary buffer version that should match the
       * one in the server for the operation to succeed. Version information
       * can be retrieved with getWithMetadata method.
       * @param {StoreOptions=} opts Optional store options.
       * @returns {Promise.<(Boolean|String|Object)>}
       * A promise that will be completed with true if the version matches
       * and the mapping was replaced, otherwise it returns false if not
       * replaced because key does not exist or version sent does not match
       * server-side version.
       * If the 'previous' option is enabled, it returns the value that was
       * replaced if the version matches. If the version does not match, the
       * current value is returned. Fianlly if the key did not exist it
       * returns undefined.
       * @memberof Client#
       * @since 0.3
       */
      replaceWithVersion: function(k, v, version, opts) {
        if (nc) nc.remove(k);
        var ctx = transport.context(MEDIUM);
        logger.debugl(function() { return ['Invoke replaceWithVersion(msgId=%d,key=%s,value=%s,version=0x%s,opts=%s)',
                                           ctx.id, u.str(k), u.str(v), version.toString('hex'), JSON.stringify(opts)]; });
        var decoder = p.decodePrevOrElse(opts, p.hasPrevious, p.complete(p.hasSuccess));
        return futureKey(ctx, 0x09, k, p.encodeKeyValueVersion(k, v, version), decoder, opts);
      },
      /**
       * Removes the given entry only if its version matches the
       * supplied version.
       *
       * @param {(String|Object)} k Key whose mapping is to be removed.
       * @param {Buffer} version binary buffer version that should match the
       * one in the server for the operation to succeed. Version information
       * can be retrieved with getWithMetadata method.
       * @param {RemoveOptions=} opts Optional remove options.
       * @returns {Promise.<(Boolean|String|Object)>}
       * A promise that will be completed with true if the version matches
       * and the mapping was removed, otherwise it returns false if not
       * removed because key does not exist or version sent does not match
       * server-side version.
       * If the 'previous' option is enabled, it returns the value that was
       * removed if the version matches. If the version does not match, the
       * current value is returned. Fianlly if the key did not exist it
       * returns undefined.
       * @memberof Client#
       * @since 0.3
       */
      removeWithVersion: function(k, version, opts) {
        if (nc) nc.remove(k);
        var ctx = transport.context(SMALL);
        logger.debugl(function() { return ['Invoke removeWithVersion(msgId=%d,key=%s,version=0x%s,opts=%s)',
                                           ctx.id, u.str(k), version.toString('hex'), JSON.stringify(opts)]; });
        var decoder = p.decodePrevOrElse(opts, p.hasPrevious, p.complete(p.hasSuccess));
        return futureKey(ctx, 0x0D, k, p.encodeKeyVersion(k, version), decoder, opts);
      },
      /**
       * Key/value entry.
       *
       * @typedef {Object} Entry
       * @property {(String|Object)} key - Entry's key.
       * @property {(String|Object)} value - Entry's value.
       * @since 0.3
       */
      /**
       * Retrieves all of the entries for the provided keys.
       *
       * @param {(String[]|Object[])} keys Keys to find values for.
       * @returns {Promise.<Entry[]>}
       * A promise that will be completed with an array of entries for all
       * keys found. If a key does not exist, there won't be an entry for that
       * key in the returned array.
       * @memberof Client#
       * @since 0.3
       */
      getAll: function(keys) {
        var ctx = transport.context(MEDIUM);
        logger.debugf('Invoke getAll(msgId=%d,keys=%s)', ctx.id, u.str(keys));
        // TODO: Validate empty keys
        return future(ctx, 0x2F, p.encodeMultiKey(keys), p.decodeCountValues());
      },
      /**
       * Multi store options defines a set of optional parameters that can be
       * passed when storing multiple entries.
       *
       * @typedef {Object} MultiStoreOptions
       * @property {DurationUnit} lifespan -
       * Lifespan for the stored entry.
       * @property {DurationUnit} maxIdle -
       * Max idle time for the stored entry.
       * @since 0.3
       */
      /**
       * Stores all of the mappings from the specified entry array.
       *
       * @param {Entry[]} pairs key/value pair mappings to be stored
       * @param {MultiStoreOptions=} opts
       * Optional storage options to apply to all entries.
       * @returns {Promise}
       * A promise that will be completed when all entries have been stored.
       * @memberof Client#
       * @since 0.3
       */
      putAll: function(pairs, opts) {
        if (nc) {
          _.each(pairs, function(pair) { nc.remove(pair.key); });
        }
        var ctx = transport.context(BIG);
        logger.debugl(function() { return ['Invoke putAll(msgId=%d,pairs=%s,opts=%s)',
                                           ctx.id, JSON.stringify(pairs), JSON.stringify(opts)]; });
        return future(ctx, 0x2D, p.encodeMultiKeyValue(pairs), p.complete(_.constant(undefined)), opts);
      },
      /**
       * Iterator options defines a set of optional parameters that
       * control how iteration occurs and the data that's iterated over.
       *
       * @typedef {Object} IteratorOptions
       * @property {Boolean} metadata - Indicates whether entries iterated
       * over also expose metadata information. This option is false by
       * default which means no metadata information is exposed on iteration.
       * @since 0.3
       */
      /**
       * Iterate over the entries stored in server(s).
       *
       * @param {Number} batchSize
       * The number of entries transferred from the server at a time.
       * @param {IteratorOptions=} opts Optional iteration settings.
       * @return {Promise.<Iterator>}
       * A promise that will be completed with an iterator that can be used
       * to retrieve stored elements.
       * @memberof Client#
       * @since 0.3
       */
      iterator: function(batchSize, opts) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke iterator(msgId=%d,batchSize=%d,opts=%s)', ctx.id, batchSize, u.str(opts));
        var remote = future(ctx, 0x31, p.encodeIterStart(batchSize, opts), p.decodeIterId);
        return remote.then(function(result) {
          return iterator(result.iterId, result.conn);
        });
      },
      /**
       * Count of entries in the server(s).
       *
       * @returns {Promise.<Number>}
       * A promise that will be completed with the number of entries stored.
       * @memberof Client#
       * @since 0.3
       */
      size: function() {
        var ctx = transport.context(TINY);
        logger.debugf('Invoke size(msgId=%d)', ctx.id);
        return futureDecodeOnly(ctx, 0x29, p.decodeVInt);
      },
      /**
       * Clear all entries stored in server(s).
       *
       * @returns {Promise}
       * A promise that will be completed when the clear has been completed.
       * @memberof Client#
       * @since 0.3
       */
      clear: function() {
        if (nc) nc.clear();
        var ctx = transport.context(TINY);
        logger.debugf('Invoke clear(msgId=%d)', ctx.id);
        return futureEmpty(ctx, 0x13);
      },
      /**
       * Pings the server(s).
       *
       * @returns {Promise}
       * A promise that will be completed when ping response was received.
       * @memberof Client#
       * @since 0.3
       */
      ping: function() {
        var ctx = transport.context(TINY);
        logger.debugf('Invoke ping(msgId=%d)', ctx.id);
        return futureDecodeOnly(ctx, 0x17, p.decodePingResponse);
      },

      /**
       * Statistic item.
       *
       * @typedef {Object} StatsItem
       * @property {String} STAT_NAME -
       * Name of the statistic.
       * @property {String} STAT_VALUE -
       * Value of the statistic.
       * @since 0.3
       */
      /**
       * Retrieve various statistics from server(s).
       *
       * @returns {Promise<StatsItem[]>}
       * A promise that will be completed with an array of statistics, where
       * each element will have a single property. This single property will
       * have the statistic name as property name and statistic value as
       * property value.
       * @memberof Client#
       * @since 0.3
       */
      stats: function() {
        var ctx = transport.context(TINY);
        logger.debugf('Invoke stats(msgId=%d)', ctx.id);
        return futureDecodeOnly(ctx, 0x15, p.decodeStringPairs);
      },
      /**
       * Listener options.
       *
       * @typedef {Object} ListenOptions
       * @property {String} listenerId - Listener identifier can be passed
       * in as parameter to register multiple event callback functions for
       * the same listener.
       * @since 0.3
       */
      /**
       * Add an event listener.
       *
       * @param {String} event
       * Event to add listener to. Possible values are:
       * 'create', 'modify', 'remove' and 'expiry'.
       * @param {Function} listener
       * Function to invoke when the listener event is received.
       * 'create' and 'modify' events callback the function with key,
       * entry version and listener id.
       * 'remove' and 'expiry' events callback the function with key
       * and listener id.
       * @param {ListenOptions=} opts Options for adding listener.
       * @returns {Promise<String>}
       * A promise that will be completed with the identifier of the listener.
       * This identifier can be used to register multiple callbacks with the
       * same listener, or to remove the listener.
       * @memberof Client#
       * @since 0.3
       */
      addListener: function(event, listener, opts) {
        if (isEventDefined(event)) {
            var ctx = transport.context(SMALL);
            if (_.has(opts, 'listenerId')) {
                var conn = listen.findConnectionListener(opts.listenerId);
                if (!f.existy(conn))
                    return Promise.reject(
                        new Error(`No server connection for listener (listenerId=${  opts.listenerId  })`));

                return listen.addLocalListener(ctx, event, listener, opts);
            } else {
                return listen.addRemoteListener(transport, ctx, event, listener, opts);
            }
        } else {
            return Promise.reject(
                new Error(`The event '${  event  }' is not supported`));
        }
      },
      /**
       * Remove an event listener.
       *
       * @param {String} listenerId
       * Listener identifier to identify listener to remove.
       * @return {Promise}
       * A promise that will be completed when the listener has been removed.
       * @memberof Client#
       * @since 0.3
       */
      removeListener: function(listenerId) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke removeListener(msgId=%d,listenerId=%s) remotely', ctx.id, listenerId);
        var conn = listen.findConnectionListener(listenerId);
        if (!f.existy(conn))
          return Promise.reject(
            new Error(`No server connection for listener (listenerId=${  listenerId  })`));

        var remote = futurePinned(ctx, 0x27, p.encodeListenerId(listenerId), p.complete(p.hasSuccess), conn);
        return remote.then(function (success) {
          if (success) {
            listen.removeListeners(listenerId);
            return true;
          }
          return false;
        });
      },
      /**
       * Continuous query options.
       *
       * @typedef {Object} ContinuousQueryOptions
       * @property {Object} [params] - Named parameter bindings for the Ickle query.
       * @since 0.16
       */
      /**
       * Register a continuous query that watches for cache changes
       * matching the given Ickle query.
       *
       * @param {String} queryString Ickle query string.
       * @param {ContinuousQueryOptions=} opts Optional CQ options.
       * @returns {Promise<Object>}
       * A promise completed with a ContinuousQuery handle.
       * Use cq.on('joining', fn), cq.on('leaving', fn), cq.on('updated', fn)
       * to receive events.
       * @memberof Client#
       * @since 0.16
       */
      addContinuousQuery: function(queryString, opts) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke addContinuousQuery(msgId=%d,query=%s)', ctx.id, queryString);
        return listen.addContinuousQueryListener(transport, ctx, queryString, opts);
      },
      /**
       * Remove a continuous query.
       *
       * @param {Object} cq ContinuousQuery handle returned by addContinuousQuery.
       * @returns {Promise}
       * A promise completed when the continuous query has been removed.
       * @memberof Client#
       * @since 0.16
       */
      removeContinuousQuery: function(cq) {
        var listenerId = cq.getListenerId();
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke removeContinuousQuery(msgId=%d,listenerId=%s)', ctx.id, listenerId);
        var conn = listen.findConnectionListener(listenerId);
        if (!f.existy(conn))
          return Promise.reject(
            new Error(`No server connection for CQ listener (listenerId=${  listenerId  })`));

        var remote = futurePinned(ctx, 0x27, p.encodeListenerId(listenerId), p.complete(p.hasSuccess), conn);
        return remote.then(function (success) {
          if (success) {
            listen.removeListeners(listenerId);
            return true;
          }
          return false;
        });
      },
      /**
       * Add script to server(s).
       *
       * @param {String} scriptName Name of the script to store.
       * @param {String} script Script to store in server.
       * @return {Promise}
       * A promise that will be completed when the script has been stored.
       * @memberof Client#
       * @since 0.3
       */
      addScript: function(scriptName, script) {
        var scriptClientOpts = f.merge(clientOpts, {cacheName: '___script_cache'});
        var scriptClient = new Client(addrs, scriptClientOpts);
        logger.debugf('Invoke addScript(scriptName=%s)', scriptName);
        return scriptClient.connect().then(function(c) {
          return c.put(scriptName, script)
              .finally(function() { return c.disconnect(); });
        });
      },
      /**
       * Script execution parameters.
       *
       * @typedef {Object} ExecParams
       * @property {String} PARAM_NAME -
       * Name of the parameter.
       * @property {String} PARAM_VALUE -
       * Value of the parameter.
       * @since 0.3
       */
      /**
       * Execute the named script passing in optional parameters.
       *
       * @param {String} scriptName Name of the script to execute.
       * @param {ExecParams[]} [params]
       * Optional array of named parameters to pass to script in server.
       * @returns {Promise<String|String[]>}
       * A promise that will be completed with either the value returned by the
       * script after execution for local scripts, or an array of values
       * returned by the script when executed in multiple servers for
       * distributed scripts.
       * @memberof Client#
       * @since 0.3
       */
      execute: function(scriptName, params) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke execute(msgId=%d,scriptName=%s,params=%s)', ctx.id, scriptName, u.str(params));
        // TODO update jsdoc, value does not need to be String, can be JSON too
        return futureExec(ctx, 0x2B, p.encodeNameParams(scriptName, params), p.decodeValue());
      },
      /**
       * Counter configuration options.
       *
       * @typedef {Object} CounterConfig
       * @property {('strong'|'weak')} type - Counter type.
       * @property {('persistent'|'volatile')} [storage='volatile'] - Storage mode.
       * @property {Number} [initialValue=0] - Initial counter value.
       * @property {Number} [lowerBound] - Lower bound (strong bounded counters only).
       * @property {Number} [upperBound] - Upper bound (strong bounded counters only).
       * @property {Number} [concurrencyLevel=16] - Concurrency level (weak counters only).
       * @since 0.14
       */
      /**
       * Create a distributed counter.
       *
       * @param {String} name Counter name.
       * @param {CounterConfig} config Counter configuration.
       * @returns {Promise.<Boolean>}
       * A promise that will be completed with true if the counter was created,
       * or false if it already exists.
       * @memberof Client#
       * @since 0.14
       */
      counterCreate: function(name, config) {
        var ctx = transport.context(MEDIUM);
        logger.debugf('Invoke counterCreate(msgId=%d,name=%s)', ctx.id, name);
        return future(ctx, 0x4B, p.encodeCounterCreate(name, config), p.decodeCounterStatus);
      },
      /**
       * Get the current value of a counter.
       *
       * @param {String} name Counter name.
       * @returns {Promise.<?Number>}
       * A promise that will be completed with the counter value,
       * or undefined if the counter is not defined.
       * @memberof Client#
       * @since 0.14
       */
      counterGet: function(name) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke counterGet(msgId=%d,name=%s)', ctx.id, name);
        return future(ctx, 0x56, p.encodeCounterName(name), p.decodeCounterValue);
      },
      /**
       * Add a value to the counter and return the new value.
       *
       * @param {String} name Counter name.
       * @param {Number} value Value to add (can be negative).
       * @returns {Promise.<?Number>}
       * A promise that will be completed with the new counter value.
       * @memberof Client#
       * @since 0.14
       */
      counterAddAndGet: function(name, value) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke counterAddAndGet(msgId=%d,name=%s,value=%d)', ctx.id, name, value);
        return future(ctx, 0x52, p.encodeCounterNameValue(name, value), p.decodeCounterValue);
      },
      /**
       * Reset the counter to its initial value.
       *
       * @param {String} name Counter name.
       * @returns {Promise.<Boolean>}
       * A promise that will be completed with true if the counter was reset.
       * @memberof Client#
       * @since 0.14
       */
      counterReset: function(name) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke counterReset(msgId=%d,name=%s)', ctx.id, name);
        return future(ctx, 0x54, p.encodeCounterName(name), p.decodeCounterStatus);
      },
      /**
       * Compare and swap the counter value.
       *
       * @param {String} name Counter name.
       * @param {Number} expect Expected current value.
       * @param {Number} update New value to set if current matches expected.
       * @returns {Promise.<?Number>}
       * A promise that will be completed with the counter value
       * (the old value if successful, or current value if not).
       * @memberof Client#
       * @since 0.14
       */
      counterCompareAndSwap: function(name, expect, update) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke counterCompareAndSwap(msgId=%d,name=%s,expect=%d,update=%d)', ctx.id, name, expect, update);
        return future(ctx, 0x58, p.encodeCounterNameTwoLongs(name, expect, update), p.decodeCounterValue);
      },
      /**
       * Check if a counter is defined.
       *
       * @param {String} name Counter name.
       * @returns {Promise.<Boolean>}
       * A promise that will be completed with true if the counter is defined.
       * @memberof Client#
       * @since 0.14
       */
      counterIsDefined: function(name) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke counterIsDefined(msgId=%d,name=%s)', ctx.id, name);
        return future(ctx, 0x4F, p.encodeCounterName(name), p.decodeCounterStatus);
      },
      /**
       * Get the configuration of a counter.
       *
       * @param {String} name Counter name.
       * @returns {Promise.<?CounterConfig>}
       * A promise that will be completed with the counter configuration,
       * or undefined if the counter is not defined.
       * @memberof Client#
       * @since 0.14
       */
      counterGetConfiguration: function(name) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke counterGetConfiguration(msgId=%d,name=%s)', ctx.id, name);
        return future(ctx, 0x4D, p.encodeCounterName(name), p.decodeCounterConfig);
      },
      /**
       * Remove a counter from the cluster.
       *
       * @param {String} name Counter name.
       * @returns {Promise.<Boolean>}
       * A promise that will be completed with true if the counter was removed.
       * @memberof Client#
       * @since 0.14
       */
      counterRemove: function(name) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke counterRemove(msgId=%d,name=%s)', ctx.id, name);
        return future(ctx, 0x5E, p.encodeCounterName(name), p.decodeCounterStatus);
      },
      /**
       * Set a value to the counter and return the previous value.
       *
       * @param {String} name Counter name.
       * @param {Number} value Value to set.
       * @returns {Promise.<?Number>}
       * A promise that will be completed with the previous counter value.
       * @memberof Client#
       * @since 0.14
       */
      counterGetAndSet: function(name, value) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke counterGetAndSet(msgId=%d,name=%s,value=%d)', ctx.id, name, value);
        return future(ctx, 0x7F, p.encodeCounterNameValue(name, value), p.decodeCounterValue);
      },
      /**
       * Get all values associated with a key in the multimap.
       *
       * @param {(String|Object)} k Key to retrieve.
       * @returns {Promise.<Array>}
       * A promise that will be completed with an array of values,
       * or an empty array if the key does not exist.
       * @memberof Client#
       * @since 0.16
       */
      multimapGet: function(k) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke multimapGet(msgId=%d,key=%s)', ctx.id, u.str(k));
        return futureKey(ctx, 0x67, k, p.encodeMultimapKey(k), p.decodeMultimapCollection());
      },
      /**
       * Add a value to the collection associated with a key in the multimap.
       *
       * @param {(String|Object)} k Key.
       * @param {(String|Object)} v Value to add.
       * @param {Object=} opts Optional store options (lifespan, maxIdle).
       * @returns {Promise}
       * A promise that will be completed when the value has been added.
       * @memberof Client#
       * @since 0.16
       */
      multimapPut: function(k, v, opts) {
        var ctx = transport.context(MEDIUM);
        logger.debugf('Invoke multimapPut(msgId=%d,key=%s,value=%s)', ctx.id, u.str(k), u.str(v));
        return futureKey(ctx, 0x6B, k, p.encodeMultimapPut(k, v), p.complete(_.constant(undefined)), opts);
      },
      /**
       * Remove all values associated with a key in the multimap.
       *
       * @param {(String|Object)} k Key to remove.
       * @returns {Promise.<Boolean>}
       * A promise that will be completed with true if the key existed.
       * @memberof Client#
       * @since 0.16
       */
      multimapRemoveKey: function(k) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke multimapRemoveKey(msgId=%d,key=%s)', ctx.id, u.str(k));
        return futureKey(ctx, 0x6D, k, p.encodeMultimapKey(k), p.decodeMultimapBoolean);
      },
      /**
       * Remove a specific value from the collection associated with a key.
       *
       * @param {(String|Object)} k Key.
       * @param {(String|Object)} v Value to remove.
       * @returns {Promise.<Boolean>}
       * A promise that will be completed with true if the entry existed.
       * @memberof Client#
       * @since 0.16
       */
      multimapRemoveEntry: function(k, v) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke multimapRemoveEntry(msgId=%d,key=%s,value=%s)', ctx.id, u.str(k), u.str(v));
        return futureKey(ctx, 0x6F, k, p.encodeMultimapKeyValue(k, v), p.decodeMultimapBoolean);
      },
      /**
       * Get the total number of key-value pairs in the multimap.
       *
       * @returns {Promise.<Number>}
       * A promise that will be completed with the total size.
       * @memberof Client#
       * @since 0.16
       */
      multimapSize: function() {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke multimapSize(msgId=%d)', ctx.id);
        return future(ctx, 0x71, p.encodeMultimapSupportsDuplicates(), p.decodeMultimapSize);
      },
      /**
       * Check whether a specific key-value pair exists in the multimap.
       *
       * @param {(String|Object)} k Key.
       * @param {(String|Object)} v Value.
       * @returns {Promise.<Boolean>}
       * A promise that will be completed with true if the entry exists.
       * @memberof Client#
       * @since 0.16
       */
      multimapContainsEntry: function(k, v) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke multimapContainsEntry(msgId=%d,key=%s,value=%s)', ctx.id, u.str(k), u.str(v));
        return futureKey(ctx, 0x73, k, p.encodeMultimapKeyValue(k, v), p.decodeMultimapBoolean);
      },
      /**
       * Check whether a key exists in the multimap.
       *
       * @param {(String|Object)} k Key to check.
       * @returns {Promise.<Boolean>}
       * A promise that will be completed with true if the key exists.
       * @memberof Client#
       * @since 0.16
       */
      multimapContainsKey: function(k) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke multimapContainsKey(msgId=%d,key=%s)', ctx.id, u.str(k));
        return futureKey(ctx, 0x75, k, p.encodeMultimapKey(k), p.decodeMultimapBoolean);
      },
      /**
       * Check whether any key contains the given value in the multimap.
       *
       * @param {(String|Object)} v Value to check.
       * @returns {Promise.<Boolean>}
       * A promise that will be completed with true if any key contains the value.
       * @memberof Client#
       * @since 0.16
       */
      multimapContainsValue: function(v) {
        var ctx = transport.context(SMALL);
        logger.debugf('Invoke multimapContainsValue(msgId=%d,value=%s)', ctx.id, u.str(v));
        return future(ctx, 0x77, p.encodeMultimapValue(v), p.decodeMultimapBoolean);
      },
      /**
       * Get server topology related information.
       *
       * @returns {TopologyInfo}
       * An object instance that can be used to query diverse information
       * related to the server topology information.
       * @memberof Client#
       * @since 0.3
       */
      getTopologyInfo: function() {
        return new TopologyInfo(transport);
      },
      /**
       * Get client information represented as a string.
       * @returns {String} String representation of the client.
       * @memberof Client#
       * @since 0.4
       */
      toString: function() {
        return util.format('Client(%s)', transport);
      },

      registerProtostreamType: function(typeName,descriptorId){
        return p.registerProtostreamType(typeName,descriptorId);
      },

      registerProtostreamRoot: function(root){
        return p.registerProtostreamRoot(root);
      },
      /**
       * Get the number of entries in the near cache.
       *
       * @returns {Number} Number of entries in the near cache, or 0 if near caching is not enabled.
       * @memberof Client#
       * @since 0.14
       */
      nearCacheSize: function() {
        return nc ? nc.size() : 0;
      },

      /**
       * Admin operations for cache lifecycle, schema management, and indexing.
       * These operations use Hot Rod server tasks (exec opcode 0x2B) with
       * predefined @@-prefixed task names.
       * @memberof Client#
       * @since 0.15
       */
      admin: {
        /**
         * Create a cache with the given configuration.
         *
         * @param {String} name Cache name.
         * @param {String} config Cache configuration (XML or JSON).
         * @param {Object} [opts] Optional settings.
         * @param {String} [opts.template] Template name to use instead of config.
         * @param {String} [opts.flags] Admin flags (e.g. 'VOLATILE' for non-persistent caches).
         * @returns {Promise} A promise that completes when the cache is created.
         * @memberof Client.admin#
         * @since 0.15
         */
        createCache: function(name, config, opts) {
          var params = {name: name};
          if (f.existy(config)) params.configuration = config;
          if (f.existy(opts) && f.existy(opts.template)) params.template = opts.template;
          if (f.existy(opts) && f.existy(opts.flags)) params.flags = opts.flags;
          var ctx = transport.context(MEDIUM);
          logger.debugf('Invoke admin.createCache(msgId=%d,name=%s)', ctx.id, name);
          return future(ctx, 0x2B, p.encodeNameParams('@@cache@create', params), p.decodeValue());
        },
        /**
         * Get an existing cache or create it with the given configuration.
         *
         * @param {String} name Cache name.
         * @param {String} config Cache configuration (XML or JSON).
         * @param {Object} [opts] Optional settings.
         * @param {String} [opts.template] Template name to use instead of config.
         * @param {String} [opts.flags] Admin flags (e.g. 'VOLATILE').
         * @returns {Promise} A promise that completes when the cache is available.
         * @memberof Client.admin#
         * @since 0.15
         */
        getOrCreateCache: function(name, config, opts) {
          var params = {name: name};
          if (f.existy(config)) params.configuration = config;
          if (f.existy(opts) && f.existy(opts.template)) params.template = opts.template;
          if (f.existy(opts) && f.existy(opts.flags)) params.flags = opts.flags;
          var ctx = transport.context(MEDIUM);
          logger.debugf('Invoke admin.getOrCreateCache(msgId=%d,name=%s)', ctx.id, name);
          return future(ctx, 0x2B, p.encodeNameParams('@@cache@getorcreate', params), p.decodeValue());
        },
        /**
         * Remove a cache.
         *
         * @param {String} name Cache name.
         * @returns {Promise} A promise that completes when the cache is removed.
         * @memberof Client.admin#
         * @since 0.15
         */
        removeCache: function(name) {
          var ctx = transport.context(SMALL);
          logger.debugf('Invoke admin.removeCache(msgId=%d,name=%s)', ctx.id, name);
          return future(ctx, 0x2B, p.encodeNameParams('@@cache@remove', {name: name}), p.decodeValue());
        },
        /**
         * List all cache names.
         *
         * @returns {Promise<String[]>} A promise that completes with the list of cache names.
         * @memberof Client.admin#
         * @since 0.15
         */
        cacheNames: function() {
          var ctx = transport.context(SMALL);
          logger.debugf('Invoke admin.cacheNames(msgId=%d)', ctx.id);
          return future(ctx, 0x2B, p.encodeNameParams('@@cache@names', {}), p.decodeValue())
            .then(function(result) { return JSON.parse(result); });
        },
        /**
         * Update a mutable configuration attribute on a cache.
         *
         * @param {String} name Cache name.
         * @param {String} attribute Attribute path (e.g. 'memory.max-count').
         * @param {String} value New attribute value.
         * @returns {Promise} A promise that completes when the attribute is updated.
         * @memberof Client.admin#
         * @since 0.15
         */
        updateConfigurationAttribute: function(name, attribute, value) {
          var ctx = transport.context(SMALL);
          logger.debugf('Invoke admin.updateConfigurationAttribute(msgId=%d,name=%s,attr=%s)', ctx.id, name, attribute);
          return future(ctx, 0x2B, p.encodeNameParams('@@cache@updateConfigurationAttribute', {
            name: name, attribute: attribute, value: value
          }), p.decodeValue());
        },
        /**
         * Rebuild indexes for a cache.
         *
         * @param {String} name Cache name.
         * @returns {Promise} A promise that completes when reindexing starts.
         * @memberof Client.admin#
         * @since 0.15
         */
        reindex: function(name) {
          var ctx = transport.context(SMALL);
          logger.debugf('Invoke admin.reindex(msgId=%d,name=%s)', ctx.id, name);
          return future(ctx, 0x2B, p.encodeNameParams('@@cache@reindex', {name: name}), p.decodeValue());
        },
        /**
         * Update the index schema for a cache.
         *
         * @param {String} name Cache name.
         * @returns {Promise} A promise that completes when the index schema is updated.
         * @memberof Client.admin#
         * @since 0.15
         */
        updateIndexSchema: function(name) {
          var ctx = transport.context(SMALL);
          logger.debugf('Invoke admin.updateIndexSchema(msgId=%d,name=%s)', ctx.id, name);
          return future(ctx, 0x2B, p.encodeNameParams('@@cache@updateindexschema', {name: name}), p.decodeValue());
        },
        /**
         * Register (create or update) a Protobuf schema on the server.
         *
         * @param {String} name Schema name (e.g. 'person.proto').
         * @param {String} schema Protobuf schema content.
         * @returns {Promise} A promise that completes when the schema is registered.
         * @memberof Client.admin#
         * @since 0.15
         */
        registerSchema: function(name, schema) {
          var ctx = transport.context(MEDIUM);
          logger.debugf('Invoke admin.registerSchema(msgId=%d,name=%s)', ctx.id, name);
          return future(ctx, 0x2B, p.encodeNameParams('@@schemas@createOrUpdate', {
            name: name, content: schema, op: 's'
          }), p.decodeValue());
        },
        /**
         * Remove a registered Protobuf schema.
         *
         * @param {String} name Schema name.
         * @returns {Promise} A promise that completes when the schema is removed.
         * @memberof Client.admin#
         * @since 0.15
         */
        removeSchema: function(name) {
          var ctx = transport.context(SMALL);
          logger.debugf('Invoke admin.removeSchema(msgId=%d,name=%s)', ctx.id, name);
          return future(ctx, 0x2B, p.encodeNameParams('@@schemas@delete', {name: name}), p.decodeValue());
        }
      },
      /**
       * Get the transaction manager for this client.
       * Transactions buffer put/remove operations locally and send them
       * to the server atomically on commit via PREPARE_TX_2.
       * During an active transaction, get() reads local writes first,
       * falling back to getWithMetadata to capture entry versions for
       * conflict detection.
       *
       * @returns {Object} Transaction manager with begin(), commit(), and rollback() methods.
       * @memberof Client#
       * @since 0.16
       */
      getTransactionManager: function() {
        return {
          begin: function() {
            if (txCtx) throw new Error('Transaction already active');
            txCtx = new tx.TransactionContext();
            logger.debugf('Transaction started (xid=%s)',
              txCtx.xid.globalTxId.toString('hex'));
            return Promise.resolve();
          },
          commit: function() {
            if (!txCtx) throw new Error('No active transaction');
            var xid = txCtx.xid;
            var mods = txCtx.getModifications();
            if (mods.length === 0) {
              txCtx = null;
              return Promise.resolve();
            }
            var ctx = transport.context(BIG);
            logger.debugf('Invoke prepareTx(msgId=%d, mods=%d)', ctx.id, mods.length);
            var decoder = p.decodeXaResponse();
            return future(ctx, 0x7D, p.encodePrepare(xid, mods, true, 60000), decoder)
              .then(function(xaCode) {
                txCtx = null;
                if (xaCode !== tx.XA_OK && xaCode !== tx.XA_RDONLY) {
                  throw new Error(`Transaction prepare failed: XA code ${xaCode}`);
                }
              })
              .catch(function(err) {
                txCtx = null;
                throw err;
              });
          },
          rollback: function() {
            if (!txCtx) throw new Error('No active transaction');
            var xid = txCtx.xid;
            var mods = txCtx.getModifications();
            if (mods.length === 0) {
              txCtx = null;
              return Promise.resolve();
            }
            var ctx = transport.context(SMALL);
            logger.debugf('Invoke rollbackTx(msgId=%d)', ctx.id);
            var decoder = p.decodeXaResponse();
            return future(ctx, 0x3F, p.encodeXidOnly(xid), decoder)
              .then(function() { txCtx = null; })
              .catch(function(err) {
                txCtx = null;
                throw err;
              });
          },
          isActive: function() {
            return txCtx !== null;
          }
        };
      }
    };
  };

  /**
   * Server topology information.
   *
   * @param {Object} transport Transport instance.
   * @returns {Object} Topology info object.
   * @constructs Topology
   * @since 0.3
   */
  var TopologyInfo = function(transport) {
    return {
      /**
       * Get the server topology identifier.
       *
       * @returns {Number} Topology identifier.
       * @memberof Topology#
       * @since 0.3
       */
      getTopologyId: function() {
        return transport.getTopologyId();
      },
      /**
       * Get the list of servers that the client is currently connected to.
       *
       * @return {ServerAddress[]} An array of server addresses.
       * @memberof Topology#
       * @since 0.3
       */
      getMembers: function() {
        return transport.getMembers();
      },
      /**
       * Find the list of server addresses that are owners for a given key.
       *
       * @param {(String|Object)} k Key to find owners for.
       * @return {ServerAddress[]}
       * An array of server addresses that are owners for the given key.
       * @memberof Topology#
       * @since 0.3
       */
      findOwners: function(k) {
        return transport.findOwners(k);
      },
      /**
       * Switch remote cache manager to a different cluster,
       * previously declared via configuration.
       *
       * @param {String} clusterName Name of the cluster to which to switch to.
       * @return {Promise<Boolean>}
       * A promise encapsulating a Boolean that indicates {@code true} if the
       * switch happened, or {@code false} otherwise.
       * @memberof Topology#
       * @since 0.4
       */
      switchToCluster: function(clusterName) {
        return transport.switchToCluster(clusterName);
      },
      /**
       * Switch remote cache manager to the default cluster,
       * previously declared via configuration.
       *
       * @return {Promise<Boolean>}
       * A promise encapsulating a Boolean that indicates {@code true} if the
       * switch happened, or {@code false} otherwise.
       * @memberof Topology#
       * @since 0.4
       */
      switchToDefaultCluster: function() {
        return transport.switchToDefaultCluster();
      }
    };
  };

  /**
   * Server address.
   *
   * @typedef {Object} ServerAddress
   * @property {String} host - Server host name.
   * @property {Number} port - Server port.
   * @since 0.3
   */
  /**
   * Infinispan client constructor taking an optional initial address,
   * multiple addresses, or a Hot Rod URI string to which the client
   * will try to connect, as well as optional configuration settings.
   *
   * @example
   * // Connect with a Hot Rod URI
   * client('hotrod://admin:password@localhost:11222')
   *
   * @example
   * // URI with TLS and query parameters
   * client('hotrods://admin:password@localhost:11222?trust_ca=/ca.pem')
   *
   * @example
   * // URI with programmatic overrides
   * client('hotrod://admin:password@localhost:11222', {authentication: {saslMechanism: 'SCRAM-SHA-256'}})
   *
   * @example
   * // URI with multiple servers
   * client('hotrod://admin:password@node1:11222,node2:11322')
   *
   * @example
   * client({port: 11222, host: 'localhost'})
   *
   * @example
   * client([{port: 11322, host: 'node1'}, {port: 11422, host: 'node2'}])
   *
   * @example
   * client({port: 11522, host: 'myhost'}, {version: '2.2'})
   *
   * @example
   * client([{port: 11522, host: 'myhost'}, {port: 11622, host: 'myhost'}],
   *        {version: '2.2', cacheName: 'myCache'})
   *
   * @param {(String|ServerAddress|ServerAddress[])} args
   * A Hot Rod URI string (hotrod:// or hotrods://), a single server address,
   * or an array of server addresses. If none provided, the client connects
   * to localhost:11222 by default.
   * @param {ClientOptions=} options
   * Optional configuration settings. When a URI is provided, these settings
   * override URI values.
   * @constructs Client
   * @returns {Promise<ReturnType<Client>>} A promise that resolves to a connected client.
   * @since 0.3
   */
  exports.flags = protocols.FLAGS;

  exports.client = function client(args, options) {
    var addrs, uriOpts;
    if (uri.isHotrodURI(args)) {
      var parsed = uri.parseHotrodURI(args);
      addrs = parsed.servers;
      uriOpts = parsed.options;
    } else {
      addrs = u.normalizeAddresses(args);
      uriOpts = {};
    }
    var merged = f.deepMerge(Client.config, uriOpts, options || {});
    var c = new Client(addrs, merged);

    return c.connect();
  };
  /**
   * Cluster information.
   *
   * @typedef {Object} Cluster
   * @property {String} name - Cluster name.
   * @property {ServerAddress[]} servers - Cluster servers details.
   * @since 0.3
   */
  /**
   * Client configuration settings. Object instances that override
   * these configuration options can be used on client construction to tweak
   * its behaviour.
   *
   * @static
   * @typedef {Object} ClientOptions
   * @property {?('auto'|'4.1'|'4.0'|'3.1'|'3.0'|'2.9'|'2.5'|'2.2')} [version='auto'] - Version of client/server protocol. Use 'auto' to negotiate the highest supported version.
   * @property {?String} [cacheName] - Optional cache name.
   * @property {?Number} [maxRetries=3] - Optional number of retries for operation.
   * @property {?Object} [ssl] - TLS/SSL properties.
   * @property {?boolean} [ssl.enabled=false] - Optional flag to enable SSL support.
   * @property {?String} [ssl.secureProtocol=TLSv1_2_method] - Optional field with secure protocol in use.
   * @property {?String[]} [ssl.trustCerts] - Optional paths of trusted SSL certificates.
   * @property {?String} [ssl.clientAuth.key] - Optional path to client authentication key.
   * @property {?String} [ssl.clientAuth.passphrase] - Optional password for client key.
   * @property {?String} [ssl.clientAuth.cert] - Optional client certificate.
   * @property {?String} [ssl.sniHostName] - Optional SNI host name.
   * @property {?String} [ssl.cryptoStore.path] - Optional crypto store path.
   * @property {?String} [ssl.cryptoStore.passphrase] - Optional password for crypto store.
   * @property {?Object} [authentication]- Authentication properties.
   * @property {?boolean} [authentication.enabled]- Enable authentication.
   * @property {?String} [authentication.saslMechanism] - Select the SASL mechanism to use. Can be one of PLAIN, DIGEST-MD5, SCRAM-SHA-1, SCRAM-SHA-256, SCRAM-SHA-384, SCRAM-SHA-512, EXTERNAL, OAUTHBEARER
   * @property {?String} [authentication.userName] - The authentication username. Required by the PLAIN, DIGEST and SCRAM mechanisms.
   * @property {?String} [authentication.password] - The authentication password. Required by the PLAIN, DIGEST and SCRAM mechanisms.
   * @property {?String} [authentication.token] - The OAuth token. Required by the OAUTHBEARER mechanism.
   * @property {?String} [authentication.authzid] - The SASL authorization ID.
   * @property {?String} [authentication.authzid] - The SASL authorization ID.
   * @property {?Object} [dataFormat] - Content-type for entry
   * @property {?String} [dataFormat.keyType] - Content-type for key
   * @property {?String} [dataFormat.valueType] - Content-type for value
   * @property {?boolean} [topologyUpdates=true] - Optional flag to controls whether the client deals with topology updates or not.
   * @property {?("text/plain"|"application/json")} [mediaType="text/plain"] - Media type of the cache contents.
   * @property {?Cluster[]} [clusters] - Optional additional clusters for cross-site failovers.
   * @property {?Object} [nearCache] - Near cache configuration. When set, enables client-side caching with server-side invalidation.
   * @property {?Number} [nearCache.maxEntries] - Maximum number of entries to store in the near cache.
   * @since 0.3
   */
  Client.config = {
    version: 'auto',        // Hot Rod protocol version (auto-negotiate)
    cacheName: undefined,   // Cache name
    maxRetries: 3,           // Maximum number of retries
    authentication: {
      enabled: false,
      serverName: 'infinispan',
      saslProperties: {},
      saslMechanism: '',
      userName: '',
      password: [],
      realm: 'default',
      token: ''
    },
    ssl: {
      enabled: false,
      secureProtocol: 'TLS_client_method',
      trustCerts: [],
      sniHostName: undefined
    },
    dataFormat : {
      keyType: 'text/plain',
      valueType: 'text/plain'
    },
    topologyUpdates: true,
    clusters: []
  };

}.call(this));
