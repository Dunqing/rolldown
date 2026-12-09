# Module runner — Design & Principles

## Summary

A module runner loads and runs modules on a server runtime (Node.js) from a Rolldown dev engine. It is meant for test runners and SSR: Vitest's experimental loader (vitest-dev/vitest#12149) and Vite's module runner fetch one module per request and link modules in JavaScript. With `experimental.devMode: { lazy: true, moduleRunner: true }` and `rolldown/experimental/module-runner`, Rolldown does the resolving, transforming and linking. The runner gets one payload per graph, and the payload registers each module as a factory in the dev runtime registry.

`ModuleRunner` extends `DevRuntime` and pulls like a page does ([hmr/design.md](../hmr/design.md), principle 2): every request carries what the runner holds, and the engine answers with the modules it lacks. `import(file)` is a lazy pull of the file: the file plus every static dependency the runner neither ran nor holds a current factory of. Modules run through `initModule`, and the runtime serves their exports with `loadExports`.

### Transport

The runner calls the engine in process. Its transport has two methods, which `DevEngine` has too, so the engine itself is a transport:

- `renderPatch(query)`: every pull of a module the runner has a number for (a lazy `import()` in a factory, a plain `import()`, a refetch), as for a page.
- `renderModuleRunnerEntry(file, query)`: the pull of `import(file)` while the runner has no number for the file. The engine maps the absolute path to the module, gives it a number, and answers like `renderPatch` with the module as a lazy root (`l`). The payload's rows number the module, so later pulls use `renderPatch`.

The runner runs no build output, so it starts with no epoch and no generation. Its first query leaves out `s` and `g`; the engine reads it as of its own epoch and the generation of its last output, and returns the epoch with the answer. `beginPayload(G, N)` gives the generation. A `Reload` answer (another engine, a generation too old to catch up) marks the runner as unusable (`reloadNeeded`); the host creates a new runner.

The host forwards the engine's pushes to the runner like to any client (`markStale(staleIds, gen)`), so a factory that an edit made old is dropped and pulled again. A runner that gets no pushes runs the factories it holds until a pull brings a catch-up.

## Design principles

1. **Reuse the pull protocol; add no second payload format.** A lazy pull already has the shape a runner needs: one payload per graph, per-module factories, a registry gate (`initModule`), and a request that says what the client holds, so a second graph leaves out modules the runner holds. The server keeps no state per runner, as it keeps none per page. The flag only changes what a browser payload cannot do on a server. Externals are the first case, and `import.meta` is the second.
2. **Every module, bundled or external, goes through the registry.** In browser payloads, an external is an `import * as` at the payload top level, outside the registry. In module runner mode, the payload's top level does `await __rolldown_runtime__.loadExternal(id)`. The factory then reads the external with `initModule(id)` / `loadExports(id)` at the position of its import, like a bundled module. `import('<external>')` becomes `importExternal(id)`. This lets a runner subclass replace any module by overriding `initModule`/`loadExports`, which is what mocks need.
3. **Stack traces map to the sources.** The engine prepares a payload's map for `__rolldown_hmr_patch.js` in the output directory, so the runner runs the payload as `<outDir>/__rolldown_hmr_patch.js?n=<nonce>` (the nonce tells payloads apart) and the `sources` of its map resolve. The runner keeps the map, and `getSourceMap(file)` hands it to a stack-trace mapper (for example Vite's `sourcemapInterceptor.retrieveSourceMap`). Node does not apply inline maps of `vm` scripts itself. The map is dropped when the runtime releases the payload (`onPayloadReleased`): then no factory or module from it is left, so no stack trace can point into it.
4. **`import.meta` belongs to the module, not the payload.** `import.meta` becomes `__rolldown_runtime__.importMeta(__rolldown_module_id__)`. The runner builds `url`, `filename`, `dirname` and `resolve` from the module's stable id and its root (the bundler's `cwd`). `import.meta.hot` keeps its own rewrite.
5. **Mocking is the runner's job, not Rolldown's.** Rolldown provides the hooks: registry overrides (`initModule`/`loadExports`), `beforeRun(ids)` (awaited after a graph's payload arrives and before its modules run, and before an external that `import()` loads runs, so a runner can build replacements asynchronously, for example from async mock factories), `reset()` (re-run every bundled module from the factories it holds, without the server; a module whose body threw rethrows that error on every import until it is evicted, as in Node), and the original factory for an "actual" import. Rolldown does not know `vi.mock`. Vitest's mock hoisting (imports turned into `await import()` after the mocks) works as is: each `import()` is a lazy boundary.
6. **The path entry is for the host only.** A page's request names modules only by the numbers the session gave out, and the engine never resolves a path a client sends (the security gate of [lazy-compilation/design.md](../lazy-compilation/design.md), #9969). `renderModuleRunnerEntry` takes a path, so it is a `DevEngine` method that only the host process calls, and it is not reachable through the pull route. It also accepts only a module that the graph holds, as the target of an `import()` (its lazy proxy) or as a module: the host cannot make the engine load a file that no entry reaches. It fails unless `experimental.devMode.moduleRunner` is set.
7. **Lazy evaluation is opt-in and conservative.** With `devMode.lazyEvaluation`, an import of a module binds to `__rolldown_runtime__.lazyExports(id)`, a namespace that runs the module on first read through `initModule` (so mocks and `reset()` apply), and the importer drops its `initModule` call. That is allowed only when no module in the importee's static closure has side effects, is CommonJS, has top-level await, or has synthesized exports (`HmrAstFinalizer::is_deferrable`). A module that only runs later, or never, then differs only in when it runs, in TDZ errors of a cycle, and in when the load error of an external it imports is thrown (on first read, like any other error of the deferred module). An `export *` source stays eager, because `__reExport` needs its exports. The verdict reads the importee's whole closure, which neither the importer's stamp nor its importee facts cover, so it is part of the importer's render cache key (`HmrStage::factory_inputs`).

## Unresolved Questions

- **The entry must be in the graph.** A test runner has to build an entry that `import()`s every test file. Letting the host add a file that no entry reaches would remove that step, at the cost of a second kind of scan root.

- **Mock hoisting costs a round trip per import of a mocking file.** Factories initialize all static dependencies before the module body (ESM order). So a `vi.mock` must turn imports into `import()`, and each one is a lazy boundary. A way to run marked statements before a factory's `initModule` calls would avoid that.
- **Lazy evaluation finds little to defer when most modules have side effects.** On the svelte.dev Vitest suite, 40 of 262 modules qualified and load time did not change measurably. Rolldown's analysis is conservative (an unknown global read is a side effect), and one module with side effects anywhere in a closure keeps the whole closure eager. Tree-shaking is off in dev mode, so the verdict comes from the statement flags (`stmt_infos`), not from `package.json#sideEffects`.
- **Lazy evaluation and held factories.** An importer's factory changes when an importee's closure gains or loses side effects, but the HMR update stamps only the changed module, so a runner that holds the importer's factory keeps the old verdict until it pulls the importer again. A new runner gets a fresh render (the verdict is in the render cache key).
- **Top-level await.** `ModuleRunner.import()` waits for the imported module's async factory. Importers of a TLA module inside the graph still do not wait (the lazy-chunk limitation in [lazy-compilation](../lazy-compilation/implementation.md)).
- **CommonJS globals.** `require` of an external, and `__dirname`/`__filename` in a bundled CommonJS module, are not rewritten.
- **Resolving externals.** `importNative` imports an external as an `import` in a file at the root would (ESM conditions, through `vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER`, still experimental in Node.js). A test runner can override it with its own rules (inlining, conditions).
- **A module id outside the root** has a stable id that `toStableId` does not produce.

## Related

- [lazy-compilation/implementation.md](../lazy-compilation/implementation.md): the payload this builds on
- [hmr/design.md](../hmr/design.md): factories and the registry
- `crates/rolldown_plugin_hmr/src/runtime/module-runner.js`: the runner
- `packages/rolldown/tests/dev/dev-module-runner.test.ts`: one payload per graph, `import.meta`, externals, `reset()`, and a mocking subclass
