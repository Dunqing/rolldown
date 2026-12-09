// @ts-check
// A module runner for server runtimes (Node.js) on top of the dev runtime registry.
// See internal-docs/module-runner/design.md.
//
// The server side is a `DevEngine` built with `experimental.devMode: { lazy: true, moduleRunner: true }`.
// `import(file)` asks the server for one payload: the file and every static dependency this
// runner does not hold yet, each as a `registerFactory` registration (lazy compilation,
// `compileEntry`). Modules run through `initModule`, so a subclass can replace any module,
// bundled or external, by overriding `initModule` / `loadExports` (that is how a test runner
// adds mocks), and `reset()` makes every bundled module run again on its next import.
import { createRequire } from 'node:module';
import nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { DevRuntime } from './runtime-extra-dev-common.js';

/**
 * The payload's `filename` and the `sources` of its `map` are relative to `dir`, the directory the
 * bundler would write the payload to (its `out_dir`); `dir` defaults to the root.
 * @typedef {{ code: string, filename?: string, map?: string, dir?: string }} ModuleRunnerPayload
 * Where `import(specifier)` with a specifier computed at runtime goes (`DevEngine#resolveDynamicImport`):
 * an external by `id`, or the bundled module `id` (a stable id) through the lazy proxy `proxyModuleId`.
 * @typedef {{ id: string, external: boolean, proxyModuleId?: string | null, isNodeMode: boolean }} ModuleRunnerDynamicImport
 * @typedef {{
 *   fetchPayload(proxyModuleId: string, clientId: string): Promise<ModuleRunnerPayload>,
 *   payloadDelivered?(filename: string): void | Promise<void>,
 *   resolveDynamicImport?(specifier: string, importer: string): Promise<ModuleRunnerDynamicImport>,
 * }} ModuleRunnerTransport
 * @typedef {{
 *   transport: ModuleRunnerTransport,
 *   root?: string,
 *   clientId?: string,
 * }} ModuleRunnerOptions
 */

export class ModuleRunner extends DevRuntime {
  /** @type {ModuleRunnerTransport} */
  transport;
  /** The `cwd` of the bundler: stable ids are relative to it. */
  root;
  /**
   * Externals loaded by `loadExternal`, by id. They live outside `moduleCache` so `reset()`
   * keeps them, like Node keeps its own module cache.
   * @type {Map<string, any>}
   */
  externals = new Map();
  /**
   * Externals that failed to load, by id, with their error. A runner may replace such a module
   * (a mock of a module that does not exist); `initModule` throws the error if it runs as is.
   * @type {Map<string, unknown>}
   */
  externalErrors = new Map();
  /** @type {Map<string, Promise<any>>} */
  #loadingExternals = new Map();
  /** @type {Map<string, object>} */
  #importMetas = new Map();
  /** @type {((id: string) => Promise<any>) | undefined} */
  #importFromRoot;

  /**
   * @param {ModuleRunnerOptions} options
   */
  constructor(options) {
    super(options.clientId ?? `module-runner-${Math.random().toString(36).slice(2)}`);
    this.transport = options.transport;
    this.root = options.root ?? process.cwd();
    this.hooks = { createModuleHotContext: () => undefined, onModuleCacheRemoval: () => {} };
  }

  /**
   * Import a module by its absolute path. One round trip for the module and its whole static
   * graph, minus the modules this runner holds already.
   * @param {string} file
   * @returns {Promise<any>}
   */
  async import(file) {
    const id = this.toStableId(file);
    const exports = await this.requestLazy(id, `${file}?rolldown-lazy=1`, 1);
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

  /** @type {Map<string, Promise<unknown>>} */
  #loadingChunks = new Map();

  /**
   * Like `DevRuntime#requestLazy`, and `beforeRun` gets the modules that are about to run for
   * the first time before any of them runs.
   * @param {string} id
   * @param {string} proxyModuleId
   * @param {boolean | 0 | 1} [isNodeMode]
   * @returns {Promise<any>}
   * @override
   */
  async requestLazy(id, proxyModuleId, isNodeMode) {
    if (!this.moduleCache.has(id) && !this.lazyRequests.has(id)) {
      if (!this.isRunnableHere(id)) {
        let loading = this.#loadingChunks.get(proxyModuleId);
        if (!loading) {
          loading = this.loadLazyChunk(proxyModuleId).finally(() =>
            this.#loadingChunks.delete(proxyModuleId),
          );
          this.#loadingChunks.set(proxyModuleId, loading);
        }
        await loading;
      }
      await this.beforeRun(this.modulesToRun(id));
    }
    return super.requestLazy(id, proxyModuleId, isNodeMode);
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
   * specifier), so a subclass can prepare replacements asynchronously, for example mocks whose
   * factories are async. `initModule` itself is synchronous.
   * @param {string[]} _ids
   * @returns {void | Promise<void>}
   */
  beforeRun(_ids) {}

  /**
   * @param {string} file
   */
  toStableId(file) {
    const relative = nodePath.relative(this.root, file);
    return relative.split(nodePath.sep).join('/');
  }

  /**
   * Run the module of `id` again on its next import, and every bundled module with it.
   * Externals stay loaded.
   */
  reset() {
    for (const id of [...this.moduleCache.keys()]) {
      if (!this.externals.has(id)) this.removeModuleCache(id);
    }
  }

  /**
   * @param {string} proxyModuleId
   * @returns {Promise<unknown>}
   * @override
   */
  async loadLazyChunk(proxyModuleId) {
    const payload = await this.transport.fetchPayload(proxyModuleId, this.clientId);
    await this.evaluatePayload(payload.code, payload.filename, payload.map, payload.dir);
    if (payload.filename) await this.transport.payloadDelivered?.(payload.filename);
    return undefined;
  }

  /**
   * A payload is a script: `await __rolldown_runtime__.loadExternal(...)` lines and
   * `registerFactory` registrations, run once.
   * @param {string} code
   * @param {string} [filename]
   * @param {string} [map] the payload's source map (JSON), kept for `getSourceMap`
   * @param {string} [dir] the directory `filename` and the map's sources are relative to
   */
  evaluatePayload(code, filename = 'rolldown-module-runner-payload.js', map, dir = this.root) {
    const file = nodePath.join(dir, filename);
    if (map) this.sourceMaps.set(file, map);
    // The wrapper shares the payload's first line, which holds only `registerGraph`, so line and
    // column positions in the module code match the source map.
    const fn = vm.runInThisContext(`(async function (__rolldown_runtime__) {${code}\n})`, {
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
   * Load an external before the factories that read it run, and register it under its id.
   * @param {string} id
   */
  async loadExternal(id) {
    if (this.externals.has(id) || this.externalErrors.has(id)) return;
    let loading = this.#loadingExternals.get(id);
    if (!loading) {
      loading = this.importNative(id).then(
        (namespace) => {
          this.externals.set(id, namespace);
          this.#loadingExternals.delete(id);
        },
        // Not fatal for the payload: a runner may replace the module (a mock of a module that
        // does not exist). `initModule` throws the error if the module itself is run.
        (error) => {
          this.externalErrors.set(id, error);
          this.#loadingExternals.delete(id);
        },
      );
      this.#loadingExternals.set(id, loading);
    }
    await loading;
  }

  /**
   * `import('<external>')` in a bundled module.
   * @param {string} id
   */
  async importExternal(id) {
    await this.loadExternal(id);
    // Like a lazy boundary: a runner may replace the external (a mock registered after the
    // importing module started, as `vi.mock` hoisting does).
    if (!this.moduleCache.has(id)) await this.beforeRun([id]);
    this.initModule(id);
    return this.loadExports(id);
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
      return this.#importFrom(nodePath.resolve(this.root, importer), request);
    }
    const resolved = await this.transport.resolveDynamicImport(request, importer);
    if (resolved.external) return this.importExternal(resolved.id);
    if (!resolved.proxyModuleId) {
      throw new Error(`No lazy proxy for \`${request}\` imported from \`${importer}\``);
    }
    const exports = await this.requestLazy(
      resolved.id,
      resolved.proxyModuleId,
      resolved.isNodeMode ? 1 : 0,
    );
    await this.#evaluated(resolved.id);
    return exports;
  }

  /** @type {Map<string, (id: string) => Promise<any>>} */
  #importers = new Map();

  /**
   * A native `import(specifier)` resolved from `file`, like an `import()` in that file.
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
    for (const name in all) {
      Object.defineProperty(target, name, { get: all[name], enumerable: true, configurable: true });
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
   * @param {string} id
   * @override
   */
  removeModuleCache(id) {
    this.moduleErrors.delete(id);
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
    let result;
    try {
      result = /** @type {unknown} */ (factory(id));
    } catch (error) {
      this.moduleErrors.set(id, error);
      throw error;
    }
    if (result instanceof Promise) {
      const done = result
        .catch((error) => {
          this.moduleErrors.set(id, error);
          throw error;
        })
        .finally(() => this.evaluating.delete(id));
      this.evaluating.set(id, done);
    }
    return this.loadExports(id);
  }

  /**
   * How an external is loaded. Override to resolve another way (for example with the test
   * runner's own rules).
   * @param {string} id
   */
  importNative(id) {
    if (nodePath.isAbsolute(id)) return import(pathToFileURL(id).href);
    // ESM resolution (`import` conditions) from the root, like an `import` in a file there.
    this.#importFromRoot ??= vm.runInThisContext('(id) => import(id)', {
      filename: nodePath.join(this.root, '__rolldown_module_runner__.js'),
      importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    });
    return /** @type {(id: string) => Promise<any>} */ (this.#importFromRoot)(id);
  }

  /**
   * `import.meta` of the module with this stable id.
   * @param {string} id
   */
  importMeta(id) {
    let meta = this.#importMetas.get(id);
    if (!meta) {
      const filename = nodePath.resolve(this.root, id);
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
      resolve: (specifier) => pathToFileURL(createRequire(base.filename).resolve(specifier)).href,
    };
  }
}
