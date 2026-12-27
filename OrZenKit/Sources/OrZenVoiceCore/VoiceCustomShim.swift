import Foundation

enum VoiceCustomShim {
    static let runtime = """
    var module = { exports: null };
    var exports = {};
    var __orzenDefined = null;
    function defineVoiceService(def) { __orzenDefined = def; return def; }
    function __orzenResolveDefinition() {
      if (__orzenDefined && typeof __orzenDefined === 'object') return __orzenDefined;
      if (module.exports && typeof module.exports === 'object') return module.exports;
      if (exports && typeof exports.start === 'function') return exports;
      return null;
    }
    function __orzenKeepAlive() {
      var def = __orzenResolveDefinition();
      return def && def.keepAlive !== undefined ? Boolean(def.keepAlive) : true;
    }

    var console = { log: function(){}, warn: function(){}, error: function(){} };
    function setTimeout(fn, ms) { return __nativeSetTimeout(fn, ms || 0); }
    function clearTimeout(id) { __nativeClearTimeout(id || 0); }
    function TextEncoder() {}
    TextEncoder.prototype.encode = function(str) { return __nativeUtf8Encode(String(str || '')); };
    function TextDecoder() {}
    TextDecoder.prototype.decode = function(bytes) { return __nativeUtf8Decode(bytes); };
    function btoa(str) { return __nativeBase64Encode(__nativeUtf8Encode(String(str || ''))); }
    function atob(str) { return __nativeUtf8Decode(__nativeBase64Decode(String(str || ''))); }

    function __wrapTensor(tid) {
      var info = __nativeOnnxTensorInfo(tid) || { type: 'unknown', dims: [], byteLength: 0 };
      var disposed = false;
      return {
        __orzenTensorId: tid,
        type: info.type,
        dims: info.dims,
        byteLength: info.byteLength,
        toBytes: function() { return disposed ? new Uint8Array(0) : __nativeOnnxTensorRead(tid); },
        toFloat32: function() {
          var b = this.toBytes();
          return new Float32Array(b.buffer, b.byteOffset, b.byteLength >> 2);
        },
        toInt32: function() {
          var b = this.toBytes();
          return new Int32Array(b.buffer, b.byteOffset, b.byteLength >> 2);
        },
        toInt64: function() {
          var b = this.toBytes();
          if (typeof BigInt64Array !== 'undefined') {
            return new BigInt64Array(b.buffer, b.byteOffset, b.byteLength >> 3);
          }
          var dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
          var out = new Array(b.byteLength >> 3);
          for (var i = 0; i < out.length; i++) out[i] = Number(dv.getBigInt64(i * 8, true));
          return out;
        },
        argmax: function(rowIndex) { return __nativeOnnxTensorArgmax(tid, rowIndex === undefined ? -1 : rowIndex); },
        dispose: function() {
          if (!disposed) {
            disposed = true;
            __nativeOnnxDisposeTensor(tid);
          }
        }
      };
    }

    function __packTensorData(type, data) {
      if (data instanceof Uint8Array || ArrayBuffer.isView(data) || data instanceof ArrayBuffer) return data;
      if (Array.isArray(data)) {
        if (type === 'float32' || type === 'float' || type === 'f32') return new Float32Array(data);
        if (type === 'int32' || type === 'i32') return new Int32Array(data);
        if (type === 'int8' || type === 'i8') return new Int8Array(data);
        if (type === 'uint8' || type === 'u8' || type === 'bool') return new Uint8Array(data);
        if (type === 'int64' || type === 'i64') {
          var buf = new ArrayBuffer(data.length * 8);
          var dv = new DataView(buf);
          for (var i = 0; i < data.length; i++) dv.setBigInt64(i * 8, BigInt(data[i]), true);
          return new Uint8Array(buf);
        }
      }
      return data;
    }

    var __sharedServices = {
      config: __nativeConfig,
      modelFiles: {
        list: function(dir) { return __nativeMFList(dir || ''); },
        exists: function(p) { return __nativeMFExists(String(p || '')); },
        stat: function(p) { return __nativeMFStat(String(p || '')); },
        readBytes: function(p, offset, length) { return __nativeMFReadBytes(String(p || ''), offset, length); },
        readText: function(p) { return __nativeMFReadText(String(p || '')); },
        writeBytes: function(p, data) { __nativeMFWriteBytes(String(p || ''), data); },
        appendBytes: function(p, data) { return __nativeMFAppendBytes(String(p || ''), data); },
        remove: function(p) { __nativeMFRemove(String(p || '')); },
        copySlice: function(src, offset, length, dst, append) {
          return __nativeMFCopySlice(String(src || ''), offset === undefined ? 0 : offset, length === undefined ? 0 : length, String(dst || ''), Boolean(append));
        },
        transposeInt8: function(src, offset, rows, cols, dst, append) {
          return __nativeMFTransposeInt8(String(src || ''), offset === undefined ? 0 : offset, rows, cols, String(dst || ''), Boolean(append));
        },
        extractZip: function(src, dst, onlyEntries) {
          return __nativeMFExtractZip(String(src || ''), String(dst || ''), onlyEntries || null);
        }
      },
      audio: {
        createFbank: function(opts) {
          var id = __nativeFbankCreate(opts || {});
          return {
            push: function(pcm) { return __nativeFbankPush(id, pcm); },
            silenceFrame: function() { return __nativeFbankSilence(id); },
            reset: function() { __nativeFbankReset(id); },
            dispose: function() { __nativeFbankFree(id); }
          };
        },
        whisperMel: function(pcm, opts) { return __nativeWhisperMel(pcm, opts || {}); }
      },
      onnx: {
        tensor: function(type, dims, data) {
          var packed = __packTensorData(String(type), data);
          var tid = __nativeOnnxCreateTensor(String(type), dims || [], packed);
          return __wrapTensor(tid);
        },
        createKVCache: function(opts) {
          opts = opts || {};
          var id = __nativeOnnxCreateKV(
            opts.layers, opts.maxLen, opts.kvHeads, opts.headDim, String(opts.dtype || 'float32')
          );
          return {
            __orzenKvId: id,
            layers: opts.layers | 0,
            maxLen: opts.maxLen | 0,
            reset: function() { __nativeOnnxResetKV(id); },
            dispose: function() { __nativeOnnxDisposeKV(id); }
          };
        },
        load: function(relPath, opts) {
          var meta = __nativeOnnxLoad(String(relPath || ''), opts || {});
          var sid = meta.id;
          var disposed = false;
          return {
            inputs: meta.inputs || [],
            outputs: meta.outputs || [],
            run: function(feeds, runOpts) {
              if (disposed) throw new Error('模型会话已释放');
              runOpts = runOpts || {};
              var list = [];
              var tempIds = [];
              var keys = Object.keys(feeds || {});
              for (var i = 0; i < keys.length; i++) {
                var k = keys[i];
                var v = feeds[k];
                if (v && typeof v.__orzenTensorId === 'number') {
                  list.push({ name: k, tensorId: v.__orzenTensorId });
                } else if (v && typeof v === 'object') {
                  var packed = __packTensorData(String(v.type), v.data);
                  var tid = __nativeOnnxCreateTensor(String(v.type), v.dims || [], packed);
                  tempIds.push(tid);
                  list.push({ name: k, tensorId: tid });
                }
              }
              var kvArg = null;
              if (runOpts.kv && runOpts.kv.cache && typeof runOpts.kv.cache.__orzenKvId === 'number') {
                kvArg = {
                  kvId: runOpts.kv.cache.__orzenKvId,
                  inputNames: runOpts.kv.inputNames || [],
                  outputNames: runOpts.kv.outputNames || [],
                  position: runOpts.kv.position === undefined ? 0 : runOpts.kv.position
                };
              }
              try {
                var raw = __nativeOnnxRun(sid, list, runOpts.outputs || null, kvArg);
                var out = {};
                var outKeys = Object.keys(raw || {});
                for (var j = 0; j < outKeys.length; j++) {
                  out[outKeys[j]] = __wrapTensor(raw[outKeys[j]]);
                }
                return out;
              } finally {
                for (var t = 0; t < tempIds.length; t++) __nativeOnnxDisposeTensor(tempIds[t]);
              }
            },
            dispose: function() {
              if (!disposed) {
                disposed = true;
                __nativeOnnxDisposeSession(sid);
              }
            }
          };
        }
      },
      storage: {
        get: function(key) {
          var raw = __nativeStorageGet(String(key));
          if (raw === null || raw === undefined) return null;
          try { return JSON.parse(raw); } catch (_) { return raw; }
        },
        set: function(key, value) {
          __nativeStorageSet(String(key), typeof value === 'string' ? value : JSON.stringify(value));
        },
        remove: function(key) { __nativeStorageRemove(String(key)); }
      },
      encoding: {
        utf8Encode: function(s) { return __nativeUtf8Encode(String(s || '')); },
        utf8Decode: function(b) { return __nativeUtf8Decode(b); },
        base64Encode: function(b) { return __nativeBase64Encode(b); },
        base64Decode: function(s) { return __nativeBase64Decode(String(s || '')); },
        hexEncode: function(b, upper) { return __nativeHexEncode(b, Boolean(upper)); },
        hexDecode: function(s) { return __nativeHexDecode(String(s || '')); }
      },
      crypto: {
        hash: function(alg, data) { return __nativeHash(String(alg), data); },
        hmac: function(alg, key, data) { return __nativeHmac(String(alg), key, data); },
        randomBytes: function(n) { return __nativeRandomBytes(n | 0); },
        randomUUID: function() { return __nativeRandomUUID(); }
      },
      zlib: {
        gzip: function(b) { return __nativeZlib('gzip', b); },
        gunzip: function(b) { return __nativeZlib('gunzip', b); },
        deflate: function(b) { return __nativeZlib('deflate', b); },
        inflate: function(b) { return __nativeZlib('inflate', b); },
        zlibCompress: function(b) { return __nativeZlib('zlibCompress', b); },
        zlibDecompress: function(b) { return __nativeZlib('zlibDecompress', b); }
      },
      ws: {
        connect: function(opts) {
          if (typeof __nativeWsConnect !== 'function') {
            return Promise.reject(new Error('准备阶段不允许联网'));
          }
          return new Promise(function(resolve, reject) {
            var queue = [];
            var waiters = [];
            var msgListeners = [];
            var closeListeners = [];
            var open = false;
            var closed = false;
            var closeErr = null;
            var socketId = 0;

            function onMessage(type, data) {
              var msg = { type: type, data: data };
              for (var i = 0; i < msgListeners.length; i++) {
                try { msgListeners[i](msg); } catch (_) {}
              }
              if (waiters.length > 0) {
                var w = waiters.shift();
                if (w.timer) clearTimeout(w.timer);
                w.resolve(msg);
              } else {
                queue.push(msg);
              }
            }

            function onClose(code, reason) {
              open = false;
              closed = true;
              closeErr = new Error(reason || ('连接关闭 (' + code + ')'));
              while (waiters.length > 0) {
                var w = waiters.shift();
                if (w.timer) clearTimeout(w.timer);
                w.reject(closeErr);
              }
              for (var i = 0; i < closeListeners.length; i++) {
                try { closeListeners[i](code, reason); } catch (_) {}
              }
            }

            __nativeWsConnect(opts || {}, function(id, selectedProtocol) {
              socketId = id;
              open = true;
              var sock = {
                get isOpen() { return open && !closed; },
                protocol: selectedProtocol,
                send: function(payload) {
                  return new Promise(function(res, rej) {
                    if (closed) return rej(closeErr || new Error('连接已关闭'));
                    __nativeWsSend(socketId, payload, res, function(e) { rej(new Error(String(e))); });
                  });
                },
                recv: function(timeoutMs) {
                  if (queue.length > 0) return Promise.resolve(queue.shift());
                  if (closed) return Promise.reject(closeErr || new Error('连接已关闭'));
                  return new Promise(function(res, rej) {
                    var waiter = { resolve: res, reject: rej, timer: 0 };
                    if (timeoutMs > 0) {
                      waiter.timer = setTimeout(function() {
                        var idx = waiters.indexOf(waiter);
                        if (idx >= 0) waiters.splice(idx, 1);
                        rej(new Error('服务器响应超时'));
                      }, timeoutMs);
                    }
                    waiters.push(waiter);
                  });
                },
                onMessage: function(fn) { msgListeners.push(fn); },
                onClose: function(fn) { closeListeners.push(fn); },
                close: function(code, reason) {
                  if (!closed) {
                    closed = true;
                    open = false;
                    __nativeWsClose(socketId, code || 1000, reason || '');
                  }
                }
              };
              resolve(sock);
            }, function(err) {
              reject(new Error(String(err || '连接失败')));
            }, onMessage, onClose);
          });
        }
      },
      sleep: function(ms) { return new Promise(function(r) { setTimeout(r, ms || 0); }); },
      nowMs: function() { return Date.now(); }
    };

    var __active = null;

    function __makeContext(token) {
      var abortCallbacks = [];
      var signal = {
        aborted: false,
        onAbort: function(fn) {
          if (signal.aborted) { try { fn(); } catch (_) {} }
          else { abortCallbacks.push(fn); }
        },
        _abort: function() {
          if (signal.aborted) return;
          signal.aborted = true;
          for (var i = 0; i < abortCallbacks.length; i++) {
            try { abortCallbacks[i](); } catch (_) {}
          }
        }
      };
      return {
        config: __sharedServices.config,
        storage: __sharedServices.storage,
        modelFiles: __sharedServices.modelFiles,
        audio: __sharedServices.audio,
        onnx: __sharedServices.onnx,
        encoding: __sharedServices.encoding,
        crypto: __sharedServices.crypto,
        zlib: __sharedServices.zlib,
        http: {
          request: function(opts) {
            if (typeof __nativeHttpRequest !== 'function') {
              return Promise.reject(new Error('准备阶段不允许联网'));
            }
            return new Promise(function(resolve, reject) {
              var reqId = 0;
              var done = false;
              if (signal.aborted) return reject(new Error('已取消'));
              reqId = __nativeHttpRequest(opts || {}, function(resp) {
                done = true;
                resp.text = function() { return __nativeUtf8Decode(resp.body); };
                resp.json = function() { return JSON.parse(__nativeUtf8Decode(resp.body)); };
                resolve(resp);
              }, function(err) {
                done = true;
                reject(new Error(String(err || '请求失败')));
              });
              signal.onAbort(function() {
                if (!done && reqId) __nativeHttpCancel(reqId);
              });
            });
          }
        },
        ws: __sharedServices.ws,
        sleep: __sharedServices.sleep,
        nowMs: __sharedServices.nowMs,
        signal: signal,
        emitPartial: function(text) {
          if (token && !signal.aborted) __nativeEmit(token, 'partial', String(text || ''));
        },
        emitFinal: function(text) {
          if (token && !signal.aborted) {
            signal.aborted = true;
            __nativeEmit(token, 'final', String(text || ''));
          }
        },
        emitError: function(msg) {
          if (token && !signal.aborted) {
            signal.aborted = true;
            __nativeEmit(token, 'error', String(msg || '识别失败'));
          }
        }
      };
    }

    var __activePrepareSignal = null;

    function __orzenAbortPrepare() {
      if (__activePrepareSignal) {
        __activePrepareSignal._abort();
        __activePrepareSignal = null;
      }
    }

    function __orzenRunPrepare(doneCb, failCb) {
      var def = __orzenResolveDefinition();
      if (!def || typeof def.prepare !== 'function') {
        doneCb();
        return;
      }
      var ctx = __makeContext(0);
      __activePrepareSignal = ctx.signal;
      ctx.http = { request: function() { return Promise.reject(new Error('准备阶段不允许联网')); } };
      ctx.ws = { connect: function() { return Promise.reject(new Error('准备阶段不允许联网')); } };
      Promise.resolve().then(function() {
        return def.prepare(ctx);
      }).then(function() {
        __activePrepareSignal = null;
        doneCb();
      }).catch(function(err) {
        __activePrepareSignal = null;
        failCb(err && err.message ? err.message : String(err));
      });
    }

    function __orzenRunPrewarm() {
      var def = __orzenResolveDefinition();
      if (!def || typeof def.prewarm !== 'function') return;
      try {
        var ctx = __makeContext(0);
        Promise.resolve(def.prewarm(ctx)).catch(function(){});
      } catch (_) {}
    }

    function __orzenStartSession(token) {
      var def = __orzenResolveDefinition();
      if (!def || typeof def.start !== 'function') {
        __nativeEmit(token, 'error', '识别服务缺少 start 方法');
        return;
      }
      var ctx = __makeContext(token);
      var state = { token: token, ctx: ctx, session: null, chain: null, failed: false, waiting: 0 };
      __active = state;
      state.chain = Promise.resolve().then(function() {
        return def.start(ctx);
      }).then(function(sess) {
        state.session = sess || {};
      }).catch(function(err) {
        state.failed = true;
        ctx.emitError(err && err.message ? err.message : String(err));
      });
    }

    function __orzenPushAudio(token, chunk) {
      var state = __active;
      if (!state || state.token !== token || state.ctx.signal.aborted || state.failed) return;
      state.waiting += 1;
      state.chain = state.chain.then(function() {
        if (state.ctx.signal.aborted || state.failed) return;
        if (state.session && typeof state.session.onAudio === 'function') {
          return state.session.onAudio(chunk);
        }
      }).then(function() { state.waiting -= 1; }).catch(function(err) {
        state.failed = true;
        state.ctx.emitError(err && err.message ? err.message : String(err));
      });
    }

    function __orzenFinishSession(token, wav) {
      var state = __active;
      if (!state || state.token !== token || state.ctx.signal.aborted || state.failed) return;
      var behind = state.waiting;
      state.chain = state.chain.then(function() {
        if (state.ctx.signal.aborted || state.failed) return;
        __nativeEmit(token, 'finishing', String(behind));
        if (state.session && typeof state.session.finish === 'function') {
          return state.session.finish(wav);
        }
        return '';
      }).then(function(result) {
        if (!state.ctx.signal.aborted && !state.failed) {
          state.ctx.emitFinal(typeof result === 'string' ? result : '');
        }
      }).catch(function(err) {
        state.failed = true;
        state.ctx.emitError(err && err.message ? err.message : String(err));
      });
    }

    function __orzenCancelSession(token) {
      var state = __active;
      if (!state || state.token !== token) return;
      state.ctx.signal._abort();
      if (state.session && typeof state.session.cancel === 'function') {
        try { state.session.cancel(); } catch (_) {}
      }
      __active = null;
    }
    """
}
