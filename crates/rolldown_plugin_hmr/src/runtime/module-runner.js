// @ts-check
// A module runner for server runtimes (Node.js) on top of the dev runtime registry.
// See internal-docs/module-runner/design.md.
//
// The server side is a `DevEngine` built with `experimental.devMode: { lazy: true, moduleRunner: true }`.
// The runner pulls like a page does (internal-docs/hmr/design.md): each request carries what the
// runner holds, and the engine answers with the modules it lacks, each as a `registerFactory`
// registration. `import(file)` of a module the runner has no number for goes to the host-only
// `renderModuleRunnerEntry(file, query)`; every other pull goes to `renderPatch(query)`. Modules
// run through `initModule`, so a subclass can replace any module, bundled or external, by
// overriding `initModule` / `loadExports` (that is how a test runner adds mocks), and `reset()`
// makes every bundled module run again on its next import.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire, isBuiltin } from 'node:module';
import nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { DevRuntime } from './runtime-extra-dev-common.js';

/**
 * @typedef {{ type: 'Patch', code: string, sourcemap?: string | null } | { type: 'Reload', reason: string }} ModuleRunnerPatchResponse
 * Where `import(specifier)` with a specifier computed at runtime goes (`DevEngine#resolveDynamicImport`):
 * an external by `id`, or the bundled module `id` (a stable id) in `file`.
 * @typedef {{ id: string, external: boolean, file?: string | null, isNodeMode: boolean }} ModuleRunnerDynamicImport
 * @typedef {{
 *   renderPatch(query: string): Promise<ModuleRunnerPatchResponse>,
 *   renderModuleRunnerEntry(file: string, query: string): Promise<ModuleRunnerPatchResponse & { epoch?: number, outDir?: string }>,
 *   resolveDynamicImport?(specifier: string, importer: string): Promise<ModuleRunnerDynamicImport>,
 * }} ModuleRunnerTransport
 * @typedef {{
 *   transport: ModuleRunnerTransport,
 *   root?: string,
 *   outDir?: string,
 *   uninitializedExportsAsUndefined?: boolean,
 *   commonJsGlobalsInEsm?: boolean,
 *   globalThisAsTopLevelThis?: boolean,
 * }} ModuleRunnerOptions
 */

/** The key of the query that `importPatch` reads the entry file from. The engine never sees it. */
const ENTRY_KEY = 'rolldown-module-runner-entry';

export class ModuleRunner extends DevRuntime {
  /**
   * Where the runner's pulls go. A `DevEngine` of `rolldown/experimental` is one.
   * @type {ModuleRunnerTransport}
   */
  transport;
  /** The `cwd` of the bundler: stable ids are relative to it. */
  root;
  /**
   * The bundler's output directory, which the `sources` of a payload's source map are relative
   * to. Unless the host sets it, the runner takes it from the engine's first answer.
   * @type {string | undefined}
   */
  outDir;
  /**
   * Whether reading an export before its declaration ran (an import cycle) gives `undefined`
   * instead of throwing a `ReferenceError`, as with Vite's SSR transform, whose export getters
   * catch the error "for backward compat". Off by default: an ES module throws.
   * See internal-docs/module-runner/design.md.
   * @type {boolean}
   */
  uninitializedExportsAsUndefined;
  /**
   * Whether an ES module gets `require`, `__filename` and `__dirname` too, as in Vitest's classic
   * runner. A CommonJS module always gets them. Off by default: as in Node, an ES module has none.
   * @type {boolean}
   */
  commonJsGlobalsInEsm;
  /**
   * Whether top-level `this` of an ES module is `globalThis`, as in Vitest's classic runner.
   * Off by default: as in Node, it is `undefined`. A CommonJS module's is its `exports` either way.
   * @type {boolean}
   */
  globalThisAsTopLevelThis;
  /**
   * Externals loaded by `loadExternal`, by registry key (see `externalKey`). They live outside
   * `moduleCache` so `reset()` keeps them, like Node keeps its own module cache.
   * @type {Map<string, any>}
   */
  externals = new Map();
  /**
   * Externals that failed to load, by registry key, with their error. A runner may replace such
   * a module (a mock of a module that does not exist); `initModule` throws the error if it runs
   * as is.
   * @type {Map<string, unknown>}
   */
  externalErrors = new Map();
  /**
   * What each external's registry key was loaded as: the specifier, and the importer (a stable
   * id) of the first load, which a runner can resolve the specifier from (to find its mocks).
   * @type {Map<string, { id: string, importer: string | undefined }>}
   */
  externalSources = new Map();
  /**
   * The registry key of each external by the directory it was imported from, then by specifier.
   * @type {Map<string, Map<string, string>>}
   */
  #externalKeys = new Map();
  /**
   * The registry keys of each specifier's copies.
   * @type {Map<string, string[]>}
   */
  #externalCopies = new Map();
  /** @type {Map<string, Promise<string>>} */
  #loadingExternals = new Map();
  /** @type {Map<string, object>} */
  #importMetas = new Map();
  /**
   * The files of the entries that `import()` pulls before the runner has their number, by
   * stable id.
   * @type {Map<string, string>}
   */
  #entryFiles = new Map();
  /** @type {Map<string, Promise<unknown>>} */
  #entryPulls = new Map();
  /**
   * The file each pulled payload runs as, by its URL (the query, see `patchUrl`).
   * @type {Map<string, string>}
   */
  #payloadFiles = new Map();

  /**
   * @param {ModuleRunnerOptions} options
   */
  constructor(options) {
    super();
    this.transport = options.transport;
    this.root = options.root ?? process.cwd();
    this.outDir = options.outDir;
    this.uninitializedExportsAsUndefined = options.uninitializedExportsAsUndefined ?? false;
    this.commonJsGlobalsInEsm = options.commonJsGlobalsInEsm ?? false;
    this.globalThisAsTopLevelThis = options.globalThisAsTopLevelThis ?? false;
    this.hooks = {
      createModuleHotContext: () => undefined,
      onModuleCacheRemoval: () => {},
      // Nothing from the payload can run any more, so no stack trace needs its map.
      onPayloadReleased: (url) => {
        const file = this.#payloadFiles.get(url);
        this.#payloadFiles.delete(url);
        if (file !== undefined) this.sourceMaps.delete(file);
      },
    };
    // The runner runs no build output, so it learns the generation from its first payload.
    this.knownGen = -1;
    // The query goes to the engine in process, so it has no URL length limit.
    this.maxQueryLength = Infinity;
  }

  /**
   * Import a module by its absolute path. One round trip for the module and its whole static
   * graph, minus the modules this runner holds already.
   * @param {string} file
   * @returns {Promise<any>}
   */
  async import(file) {
    const id = this.toStableId(file);
    if (!this.nums.has(id) && !this.moduleCache.has(id)) await this.#pullEntry(id, file);
    const exports = await this.requestLazy(id);
    await this.#evaluated(id);
    return exports;
  }

  /**
   * Waits for the body of a module with top-level await (an async factory), like a native
   * `import()`, and throws the error of a body that threw, on this import and every later one.
   * Only the module's own body: a dependency with top-level await is not waited for.
   * See internal-docs/module-runner/design.md.
   * @param {string} id
   */
  async #evaluated(id) {
    await this.evaluating.get(id);
    if (this.moduleErrors.has(id)) throw this.moduleErrors.get(id);
  }

  /**
   * The pulls of `requestLazy` that are on the way, by the id they pull.
   * @type {Map<string, Promise<void>>}
   */
  #lazyPulls = new Map();

  /**
   * Like `DevRuntime#requestLazy`, and `beforeRun` gets the modules that are about to run for
   * the first time before any of them runs: the pull comes first, so the payload is in.
   * @param {string} id
   * @param {boolean | 0 | 1} [isNodeMode]
   * @returns {Promise<any>}
   * @override
   */
  async requestLazy(id, isNodeMode) {
    if (!this.moduleCache.has(id) && !this.lazyRequests.has(id)) {
      if (this.needsRequest(id) && this.nums.has(id)) {
        let pulling = this.#lazyPulls.get(id);
        if (!pulling) {
          pulling = (async () => {
            // As `DevRuntime#requestLazy`: a second pull describes the runner as it is now.
            for (let pulls = 0; pulls < 2 && this.needsRequest(id); pulls++) {
              this.throwIfReloadNeeded();
              await this.pullPatch(new Set(), new Set([id]));
            }
          })().finally(() => this.#lazyPulls.delete(id));
          this.#lazyPulls.set(id, pulling);
        }
        await pulling;
      }
      await this.beforeRun(this.modulesToRun(id));
    }
    await this.#waitForPendingBodies(id);
    return super.requestLazy(id, isNodeMode);
  }

  /**
   * @param {string} id
   * @returns {Promise<any>}
   * @override
   */
  loadDynamic(id) {
    if (this.evaluating.size === 0) return super.loadDynamic(id);
    return this.#waitForPendingBodies(id).then(() => super.loadDynamic(id));
  }

  /**
   * The async module bodies that the current code runs in, innermost first: a module that
   * `import()`s another module that imports it does not wait for itself. `done` is the run's
   * promise in `evaluating`, once the factory returned it: a callback that a body left behind
   * keeps the body's store after the run settled or `reset()` evicted it, and must wait then.
   * @typedef {{ id: string, parent: RunningBody | undefined, done?: Promise<unknown> }} RunningBody
   * @type {AsyncLocalStorage<RunningBody>}
   */
  #runningBodies = new AsyncLocalStorage();

  /**
   * Waits for the modules in the static closure of `id` (`id` included) whose top-level await is
   * still pending, as a native `import()` waits for an async module graph: a dependency that an
   * earlier import started is not used half-initialized. A module whose pending run the current
   * code runs in is not waited for (nor what it imports), or an `import()` from its own top-level
   * await would never settle. That includes callbacks the body left behind while the run is
   * pending. Only the bodies that started before this import: an async dependency that this
   * import runs for the first time is still not waited for.
   * See internal-docs/module-runner/design.md.
   * @param {string} id
   */
  async #waitForPendingBodies(id) {
    if (this.evaluating.size === 0) return;
    const running = new Set();
    for (let body = this.#runningBodies.getStore(); body; body = body.parent) {
      // Still in the factory's synchronous part, or its run is the pending one.
      if (!body.done || this.evaluating.get(body.id) === body.done) running.add(body.id);
    }
    const pending = [];
    const seen = new Set([id]);
    const queue = [id];
    for (const current of queue) {
      if (running.has(current)) continue;
      const evaluating = this.evaluating.get(current);
      // Its error is thrown where the module is used.
      if (evaluating) pending.push(evaluating.catch(() => {}));
      for (const dep of this.staticImports.get(current)?.edges ?? []) {
        if (!seen.has(dep)) {
          seen.add(dep);
          queue.push(dep);
        }
      }
    }
    await Promise.all(pending);
  }

  /**
   * The modules that running `id` runs for the first time: its static closure without the
   * modules that ran already.
   * @param {string} id
   * @returns {string[]}
   */
  modulesToRun(id) {
    const seen = new Set([id]);
    const queue = [id];
    for (const current of queue) {
      if (this.moduleCache.has(current)) continue;
      for (const dep of this.staticImports.get(current)?.edges ?? []) {
        if (!seen.has(dep)) {
          seen.add(dep);
          queue.push(dep);
        }
      }
    }
    return queue.filter((current) => !this.moduleCache.has(current));
  }

  /**
   * Called before the modules of `ids` run for the first time (after their payload arrived,
   * and before an external that `import()` loads runs; `ids` then holds only that external's
   * registry key, see `externalKey`), so a subclass can prepare replacements asynchronously, for example mocks whose
   * factories are async. `initModule` itself is synchronous.
   * @param {string[]} _ids
   * @returns {void | Promise<void>}
   */
  beforeRun(_ids) {}

  /**
   * The first pull of a module that the runner has no number for: its payload numbers it.
   * @param {string} id
   * @param {string} file
   */
  #pullEntry(id, file) {
    let pull = this.#entryPulls.get(id);
    if (!pull) {
      this.throwIfReloadNeeded();
      this.#entryFiles.set(id, file);
      pull = this.pullPatch(new Set(), new Set([id])).finally(() => {
        this.#entryFiles.delete(id);
        this.#entryPulls.delete(id);
      });
      this.#entryPulls.set(id, pull);
    }
    return pull;
  }

  /**
   * @param {string} file
   */
  toStableId(file) {
    const relative = nodePath.relative(this.root, file);
    return relative.split(nodePath.sep).join('/');
  }

  /**
   * Like `DevRuntime#encodeHave`, but `s` is left out while the runner does not know the epoch:
   * it then holds no module numbers, and the engine reads the query as of its own epoch.
   * @param {Set<string>} updateIds
   * @param {Set<string>} [lazyIds]
   * @param {number} [nonce]
   * @override
   */
  encodeHave(updateIds, lazyIds = new Set(), nonce) {
    // An entry goes by its file: the engine gives it a number if it has none yet.
    const entries = [...lazyIds].filter((id) => this.#entryFiles.has(id));
    const known =
      entries.length > 0 ? new Set([...lazyIds].filter((id) => !this.#entryFiles.has(id))) : lazyIds;
    let query = super.encodeHave(updateIds, known, nonce);
    if (this.epoch === undefined) query = query.replace(/^s=\d+&/, '');
    // One entry per pull: `#pullEntry` pulls it alone.
    const file = entries.length > 0 ? this.#entryFiles.get(entries[0]) : undefined;
    if (file !== undefined) query += `&${ENTRY_KEY}=${encodeURIComponent(file)}`;
    return query;
  }

  /**
   * The query is the key of the payload (see `onPayloadReleased`): no URL is fetched.
   * @param {string} query
   * @override
   */
  patchUrl(query) {
    return query;
  }

  /**
   * Pulls the payload of `query` from the transport and evaluates it. A `Reload` answer means
   * this runner cannot be served any more (for example the engine restarted): the host creates
   * a new runner.
   * @param {string} url the query, from `patchUrl`
   * @override
   */
  async importPatch(url) {
    const params = new URLSearchParams(url);
    const file = params.get(ENTRY_KEY);
    let response;
    if (file === null) {
      response = await this.transport.renderPatch(url);
    } else {
      params.delete(ENTRY_KEY);
      const entryResponse = await this.transport.renderModuleRunnerEntry(file, params.toString());
      if (entryResponse.type === 'Patch') {
        if (this.epoch === undefined) this.epoch = entryResponse.epoch;
        this.outDir ??= entryResponse.outDir;
      }
      response = entryResponse;
    }
    if (response.type === 'Reload') {
      this.reloadNeeded(response.reason);
      return;
    }
    // The engine prepares the map for `__rolldown_hmr_patch.js` in the output directory. The nonce
    // tells payloads apart in stack traces and in `getSourceMap`.
    const filename = `__rolldown_hmr_patch.js?n=${params.get('n') ?? ''}`;
    if (response.sourcemap) {
      this.#payloadFiles.set(url, nodePath.join(this.outDir ?? this.root, filename));
    }
    await this.evaluatePayload(response.code, filename, response.sourcemap ?? undefined);
  }

  /**
   * Make every bundled module run again on its next import, from the factories the runner holds.
   * Externals stay loaded.
   */
  reset() {
    for (const id of [...this.moduleCache.keys()]) {
      if (!this.externals.has(id)) this.removeModuleCache(id);
    }
  }

  /**
   * A payload is a script: `await __rolldown_runtime__.loadExternal(...)` lines and
   * `registerFactory` registrations, run once. A browser imports it as an ES module, so it runs in
   * strict mode here too.
   * @param {string} code
   * @param {string} [filename]
   * @param {string} [map] the payload's source map (JSON), kept for `getSourceMap`
   * @param {string} [dir] the directory `filename` and the map's sources are relative to
   */
  evaluatePayload(
    code,
    filename = 'rolldown-module-runner-payload.js',
    map,
    dir = this.outDir ?? this.root,
  ) {
    const file = nodePath.join(dir, filename);
    if (map) this.sourceMaps.set(file, map);
    // The wrapper shares the payload's first line, which holds only `beginPayload`, so line and
    // column positions in the module code match the source map.
    const fn = vm.runInThisContext(`(async function (__rolldown_runtime__) {'use strict';${code}\n})`, {
      filename: file,
      importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    });
    return fn(this);
  }

  /** @type {Map<string, object>} */
  #lazyNamespaces = new Map();

  /**
   * Lazy evaluation (`experimental.devMode.lazyEvaluation`): the namespace of a module that runs
   * when it is first read. Every read goes through `initModule`, so a module that `reset()` or a
   * mock replaced is read from its current registration.
   * @param {string} id
   * @returns {object}
   */
  lazyExports(id) {
    let namespace = this.#lazyNamespaces.get(id);
    if (!namespace) {
      const exportsOf = () => this.initModule(id);
      namespace = new Proxy(Object.create(null), {
        get: (_, key) => exportsOf()[key],
        has: (_, key) => key in exportsOf(),
        ownKeys: () => Reflect.ownKeys(exportsOf()),
        getOwnPropertyDescriptor: (_, key) => {
          const descriptor = Reflect.getOwnPropertyDescriptor(exportsOf(), key);
          // The proxy target has none of these properties, so they must be configurable.
          if (descriptor) descriptor.configurable = true;
          return descriptor;
        },
        set: () => false,
        // A redefined export (`vi.spyOn`) lands on the module's namespace.
        defineProperty: (_, key, descriptor) =>
          Reflect.defineProperty(exportsOf(), key, descriptor),
        deleteProperty: () => false,
      });
      this.#lazyNamespaces.set(id, namespace);
    }
    return namespace;
  }

  /**
   * Source maps of the evaluated payloads, by the file name their code runs under.
   * @type {Map<string, string>}
   */
  sourceMaps = new Map();

  /**
   * The source map of a payload, for a stack trace mapper (for example Vite's
   * `sourcemapInterceptor.retrieveSourceMap`): `{ url, map }` with `map` as JSON text.
   * @param {string} file
   * @returns {{ url: string, map: string } | null}
   */
  getSourceMap(file) {
    const map = this.sourceMaps.get(file);
    return map ? { url: file, map } : null;
  }

  /**
   * Load an external before the factories that read it run, and register it. Resolves to its
   * registry key (see `externalKey`).
   * @param {string} id
   * @param {string} [importer] the stable id of the module that imports it
   * @returns {Promise<string>}
   */
  async loadExternal(id, importer) {
    const scope = this.#scopeOf(id, importer);
    return this.#externalKeys.get(scope)?.get(id) ?? this.#load(id, importer, scope);
  }

  /**
   * The registry key of the external `id` that `importer` (a stable id) imports, once
   * `loadExternal` loaded it from there. A bare specifier resolves from the importer's
   * directory, as in Node, so two importers may get different copies of a package. Importers
   * that get the same module (the same namespace from Node) share its key, which is `id` for the
   * first copy loaded and `<id>\0<directory>` for each other copy. An absolute path or a builtin
   * is its own key.
   * @param {string} id
   * @param {string} [importer]
   * @returns {string}
   */
  externalKey(id, importer) {
    return this.#externalKeys.get(this.#scopeOf(id, importer))?.get(id) ?? id;
  }

  /** @type {Map<string | undefined, string>} */
  #scopes = new Map();

  /**
   * The directory a specifier resolves from in `importer`: Node resolves a bare or relative
   * specifier, `#imports` included, from the importing file's directory.
   * @param {string} id
   * @param {string | undefined} importer
   */
  #scopeOf(id, importer) {
    if (nodePath.isAbsolute(id) || isBuiltin(id)) return '';
    let scope = this.#scopes.get(importer);
    if (scope === undefined) {
      scope = nodePath.dirname(this.#resolveFrom(importer));
      this.#scopes.set(importer, scope);
    }
    return scope;
  }

  /**
   * Loads an external from `scope`, or waits for the load of it that is on the way, and resolves
   * to its registry key. An earlier error stays in `externalErrors` until this load settles.
   * The first directory that starts a load of a specifier gets the plain `id` for a copy it is
   * the first to load, so which key a copy gets does not depend on which load settles first.
   * @param {string} id
   * @param {string | undefined} importer
   * @param {string} scope
   * @returns {Promise<string>}
   */
  #load(id, importer, scope) {
    const loadingKey = `${scope}\0${id}`;
    let loading = this.#loadingExternals.get(loadingKey);
    if (!loading) {
      if (!this.#firstScopes.has(id)) this.#firstScopes.set(id, scope);
      loading = this.importNative(id, importer)
        .then(
          (namespace) => this.#registerExternal(id, importer, scope, { namespace }),
          // Not fatal for the payload: a runner may replace the module (a mock of a module that
          // does not exist). `initModule` throws the error if the module itself is run.
          (error) => this.#registerExternal(id, importer, scope, { error }),
        )
        .finally(() => this.#loadingExternals.delete(loadingKey));
      this.#loadingExternals.set(loadingKey, loading);
    }
    return loading;
  }

  /**
   * The directory that started the first load of each specifier.
   * @type {Map<string, string>}
   */
  #firstScopes = new Map();

  /**
   * Gives a load of `id` from `scope` its registry key: the key of the copy Node handed out
   * already (the same namespace); otherwise the key this scope had (a load that failed, tried
   * again), or a new one. A failed load keeps a key of its own scope, so that a retry that
   * succeeds in one directory gives its copy to no other directory. A failed key that a retry
   * left for another copy's key is dropped, unless a module (a mock) is registered under it.
   * @param {string} id
   * @param {string | undefined} importer
   * @param {string} scope
   * @param {{ namespace: any } | { error: unknown }} result
   * @returns {string}
   */
  #registerExternal(id, importer, scope, result) {
    let copies = this.#externalCopies.get(id);
    if (!copies) {
      copies = [];
      this.#externalCopies.set(id, copies);
    }
    let keys = this.#externalKeys.get(scope);
    if (!keys) {
      keys = new Map();
      this.#externalKeys.set(scope, keys);
    }
    let key =
      'namespace' in result
        ? copies.find((copy) => this.externals.get(copy) === result.namespace)
        : undefined;
    const previous = keys.get(id);
    key ??= previous;
    if (previous !== undefined && previous !== key && !this.moduleCache.has(previous)) {
      copies.splice(copies.indexOf(previous), 1);
      this.externalErrors.delete(previous);
      this.externalSources.delete(previous);
    }
    if (key === undefined) {
      key =
        this.#firstScopes.get(id) === scope && !copies.includes(id) ? id : `${id}\0${scope}`;
      copies.push(key);
      this.externalSources.set(key, { id, importer });
    }
    if ('namespace' in result) {
      this.externals.set(key, result.namespace);
      this.externalErrors.delete(key);
    } else {
      this.externalErrors.set(key, result.error);
    }
    keys.set(id, key);
    return key;
  }

  /**
   * `import('<external>')` in a bundled module.
   * @param {string} id
   * @param {string} [importer] the stable id of the module that imports it
   */
  async importExternal(id, importer) {
    const scope = this.#scopeOf(id, importer);
    let key = this.#externalKeys.get(scope)?.get(id);
    // Like Node, which does not keep a failed load: a later `import()` tries again (the file may
    // exist now). A replacement (a mock) of the module stays.
    if (key === undefined || (!this.externals.has(key) && !this.moduleCache.has(key))) {
      key = await this.#load(id, importer, scope);
    }
    // Like a lazy boundary: a runner may replace the external (a mock registered after the
    // importing module started, as `vi.mock` hoisting does).
    if (!this.moduleCache.has(key)) await this.beforeRun([key]);
    this.initModule(key);
    return this.loadExports(key);
  }

  /**
   * `import(specifier)` with a specifier computed at runtime in the module `importer` (a stable
   * id). Like Vite's module runner, it resolves from the importer, through the server: the
   * bundler resolves it as it resolves a dynamic import in the build (`resolveId` hooks,
   * `external`), and a bundled module comes as one payload like a lazy `import()`. Without
   * `transport.resolveDynamicImport`, Node resolves it from the importer's file.
   * @param {unknown} specifier
   * @param {string} importer
   * @returns {Promise<any>}
   */
  async dynamicImport(specifier, importer) {
    // Like `import()`, which converts its argument to a string.
    const request = String(specifier);
    if (!this.transport.resolveDynamicImport) {
      return this.#importFrom(this.#resolveFrom(importer), request);
    }
    let resolved;
    try {
      resolved = await this.transport.resolveDynamicImport(request, importer);
    } catch (error) {
      // Like a native `import()` of a module that does not exist. Other errors (a plugin that
      // threw) keep their own code.
      if (
        error instanceof Error &&
        !('code' in error) &&
        Object.isExtensible(error) &&
        /\bCannot find module\b/.test(error.message)
      ) {
        Object.assign(error, { code: 'ERR_MODULE_NOT_FOUND' });
      }
      throw error;
    }
    if (resolved.external) return this.importExternal(resolved.id, importer);
    if (!resolved.file) {
      throw new Error(`No file for \`${request}\` imported from \`${importer}\``);
    }
    // No module imports it statically or with a literal, so only the host's entry pull may scan
    // it into the graph: pull it by its file, also when the runner has a number for it.
    if (!this.moduleCache.has(resolved.id) && this.needsRequest(resolved.id)) {
      await this.#pullEntry(resolved.id, resolved.file);
    }
    const exports = await this.requestLazy(resolved.id, resolved.isNodeMode ? 1 : 0);
    await this.#evaluated(resolved.id);
    return exports;
  }

  /** @type {Map<string, (id: string) => Promise<any>>} */
  #importers = new Map();

  /**
   * A native `import(specifier)` resolved from `file`, like an `import()` in that file (Node's
   * errors name the file too). One small script per file.
   * @param {string} file
   * @param {string} specifier
   * @returns {Promise<any>}
   */
  #importFrom(file, specifier) {
    let importFrom = this.#importers.get(file);
    if (!importFrom) {
      importFrom = /** @type {(id: string) => Promise<any>} */ (
        vm.runInThisContext('(id) => import(id)', {
          filename: file,
          importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
        })
      );
      this.#importers.set(file, importFrom);
    }
    return importFrom(specifier);
  }

  /**
   * The namespace of a bundled module. Like Vite's SSR transform, every export is a configurable
   * getter, so a test runner can redefine it (`vi.spyOn(namespace, 'name')`).
   * @param {Record<string, () => unknown>} all
   * @param {number} [flags] as `__exportAll` in the runtime: `1` no `Symbol.toStringTag`, `2` stays extensible
   * @internal
   */
  __exportAll = (all, flags = 0) => {
    const target = Object.setPrototypeOf({}, null);
    const orUndefined = this.uninitializedExportsAsUndefined;
    for (const name in all) {
      const getter = all[name];
      Object.defineProperty(target, name, {
        get: orUndefined
          ? () => {
              try {
                return getter();
              } catch (error) {
                // Only the binding's TDZ error; anything else (a lazy namespace that runs a
                // module) is not hidden.
                if (
                  error instanceof ReferenceError &&
                  / before initialization$/.test(error.message) &&
                  !this.#bodyErrors.has(error)
                ) {
                  return undefined;
                }
                throw error;
              }
            }
          : getter,
        enumerable: true,
        configurable: true,
      });
    }
    if (!(flags & 1)) Object.defineProperty(target, Symbol.toStringTag, { value: 'Module' });
    return flags & 2 ? target : Object.preventExtensions(target);
  };

  /**
   * `export * from`: copies the exports of `mod` but `default` to `target` as configurable getters,
   * like `__exportAll`.
   * @param {object} target
   * @param {any} mod
   * @internal
   */
  __reExport = (target, mod) => {
    if ((mod && typeof mod === 'object') || typeof mod === 'function') {
      for (const key of Object.getOwnPropertyNames(mod)) {
        if (key === 'default' || Object.prototype.hasOwnProperty.call(target, key)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(mod, key);
        Object.defineProperty(target, key, {
          get: () => mod[key],
          enumerable: !descriptor || descriptor.enumerable,
          configurable: true,
        });
      }
    }
    return target;
  };

  /**
   * Errors thrown by module bodies, by id, until the module is evicted (`removeModuleCache`,
   * `reset()`).
   * @type {Map<string, unknown>}
   */
  moduleErrors = new Map();

  /**
   * Errors that module bodies threw, so that `uninitializedExportsAsUndefined` does not hide a
   * body's own TDZ error that an export getter passes on (a lazy namespace runs the body).
   * @type {WeakSet<object>}
   */
  #bodyErrors = new WeakSet();

  /**
   * @param {string} id
   * @override
   */
  removeModuleCache(id) {
    this.moduleErrors.delete(id);
    this.evaluating.delete(id);
    return super.removeModuleCache(id);
  }

  /**
   * The bodies of async factories (modules with top-level await) still running, by id.
   * @type {Map<string, Promise<unknown>>}
   */
  evaluating = new Map();

  /**
   * Like `DevRuntime#initModule`, and externals are registered on first use from the namespace
   * that `loadExternal` loaded. The promise of an async factory is kept in `evaluating`.
   * @param {string} id
   * @override
   */
  initModule(id) {
    // Like Node, a module whose body threw throws the same error on every later import, instead
    // of handing out the exports it registered before it threw.
    if (this.moduleErrors.has(id)) throw this.moduleErrors.get(id);
    if (this.moduleCache.has(id)) return this.loadExports(id);
    const factory = this.factories.get(id);
    if (!factory && this.externals.has(id)) {
      this.registerModule(id, { exports: this.externals.get(id) });
      return this.loadExports(id);
    }
    if (!factory && this.externalErrors.has(id)) throw this.externalErrors.get(id);
    if (!factory) return super.initModule(id);
    // As `DevRuntime#initModule`: the payload stays in use while a module it ran is cached.
    this.setPayloadOf(this.modulePayloads, id, this.factoryPayloads.get(id));
    let result;
    /** @type {RunningBody | undefined} */
    let body;
    try {
      // The module body is the factory's body, so the factory's `this` is the top-level `this`.
      const thisValue = this.globalThisAsTopLevelThis ? globalThis : undefined;
      if (Object.prototype.toString.call(factory) === '[object AsyncFunction]') {
        body = { id, parent: this.#runningBodies.getStore() };
        result = /** @type {unknown} */ (
          this.#runningBodies.run(body, () => factory.call(thisValue, id))
        );
      } else {
        result = /** @type {unknown} */ (factory.call(thisValue, id));
      }
    } catch (error) {
      this.moduleErrors.set(id, error);
      if (typeof error === 'object' && error !== null) this.#bodyErrors.add(error);
      throw error;
    }
    if (result instanceof Promise) {
      // A run that `reset()` evicted while its top-level await was pending leaves the state of
      // the module's next run alone.
      /** @type {Promise<unknown>} */
      const done = result
        .catch((error) => {
          if (this.evaluating.get(id) === done) this.moduleErrors.set(id, error);
          throw error;
        })
        .finally(() => {
          if (this.evaluating.get(id) === done) this.evaluating.delete(id);
        });
      this.evaluating.set(id, done);
      if (body) body.done = done;
    }
    return this.loadExports(id);
  }

  /**
   * How an external is loaded. Override to resolve another way (for example with the test
   * runner's own rules).
   * @param {string} id
   * @param {string} [importer] the stable id of the module that imports it
   */
  importNative(id, importer) {
    if (nodePath.isAbsolute(id)) return import(pathToFileURL(id).href);
    // ESM resolution (`import` conditions) from the importer, like an `import` in its file, or
    // from the root when the importer is not a file (a virtual module).
    return this.#importFrom(this.#resolveFrom(importer), id);
  }

  /**
   * The file of the module with this stable id: without its query, and `undefined` for a
   * virtual module (`\0`, which a stable id may spell as `\\0`).
   * @param {string} id
   * @returns {string | undefined}
   */
  #fileOf(id) {
    if (id.startsWith('\0') || id.startsWith('\\0')) return undefined;
    const query = id.indexOf('?');
    return nodePath.resolve(this.root, query === -1 ? id : id.slice(0, query));
  }

  /**
   * The file an external that `importer` imports resolves from.
   * @param {string | undefined} importer
   */
  #resolveFrom(importer) {
    return (
      (importer === undefined ? undefined : this.#fileOf(importer)) ??
      nodePath.join(this.root, '__rolldown_module_runner__.js')
    );
  }

  /** @type {Map<string, NodeJS.Require>} */
  #requires = new Map();

  /**
   * A read of `require`, `__filename` or `__dirname` in the module with this stable id: the
   * module's own, as in Node. An ES module gets them only with `commonJsGlobalsInEsm`; otherwise
   * the read is a read of the global, as without the runner.
   * @param {string} id
   * @param {'require' | '__filename' | '__dirname'} name
   * @param {number} [flags] `1` an ES module, `2` the read is `typeof <name>`
   */
  commonJsGlobal(id, name, flags = 0) {
    if (flags & 1 && !this.commonJsGlobalsInEsm) {
      if (name in globalThis) return /** @type {any} */ (globalThis)[name];
      if (flags & 2) return undefined;
      throw new ReferenceError(`${name} is not defined`);
    }
    const filename = this.#fileOf(id) ?? nodePath.join(this.root, '__rolldown_module_runner__.js');
    if (name === '__filename') return filename;
    if (name === '__dirname') return nodePath.dirname(filename);
    let require = this.#requires.get(id);
    if (!require) {
      require = createRequire(filename);
      this.#requires.set(id, require);
    }
    return require;
  }

  /**
   * `import.meta` of the module with this stable id.
   * @param {string} id
   */
  importMeta(id) {
    let meta = this.#importMetas.get(id);
    if (!meta) {
      const filename = this.#fileOf(id) ?? nodePath.resolve(this.root, id);
      const url = pathToFileURL(filename).href;
      meta = this.createImportMeta(id, { url, filename, dirname: nodePath.dirname(filename) });
      this.#importMetas.set(id, meta);
    }
    return meta;
  }

  /**
   * Override to add properties (for example `env`).
   * @param {string} _id
   * @param {{ url: string, filename: string, dirname: string }} base
   * @returns {object}
   */
  createImportMeta(_id, base) {
    return {
      ...base,
      /** @param {string} specifier */
      // CommonJS resolution (no `import` conditions); only a builtin resolves as in Node.
      resolve: (specifier) =>
        isBuiltin(specifier)
          ? specifier.startsWith('node:')
            ? specifier
            : `node:${specifier}`
          : pathToFileURL(createRequire(base.filename).resolve(specifier)).href,
    };
  }
}
