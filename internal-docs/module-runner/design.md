# Module runner — Design & Principles

## Summary

A module runner loads and runs modules on a server runtime (Node.js) from a Rolldown dev engine. It is meant for test runners and SSR: Vitest's experimental loader (vitest-dev/vitest#12149) and Vite's module runner fetch one module per request and link modules in JavaScript. With `experimental.devMode: { lazy: true, moduleRunner: true }` and `rolldown/experimental/module-runner`, Rolldown does the resolving, transforming and linking. The runner gets one payload per graph, and the payload registers each module as a factory in the dev runtime registry.

`ModuleRunner` extends `DevRuntime`. `import(file)` asks for the file's lazy chunk (`compileEntry` on the file's lazy proxy): the file plus every static dependency the client does not hold yet. Modules run through `initModule`, and the runtime serves their exports with `loadExports`.

## Design principles

1. **Reuse lazy compilation; add no second payload format.** A lazy chunk already has the shape a runner needs: one payload per graph, per-module factories, a registry gate (`initModule`), and per-client possession tracking, so a second graph leaves out modules the client holds. The flag only changes what a browser payload cannot do on a server. Externals are the first case, and `import.meta` is the second.
2. **Every module, bundled or external, goes through the registry.** In browser payloads, an external is an `import * as` at the payload top level, outside the registry. In module runner mode, the payload's top level does `await __rolldown_runtime__.loadExternal(id)`. The factory then reads the external with `initModule(id)` / `loadExports(id)` at the position of its import, like a bundled module. `import('<external>')` becomes `importExternal(id)`. This lets a runner subclass replace any module by overriding `initModule`/`loadExports`, which is what mocks need.
3. **Stack traces map to the sources.** A payload runs under `<dir>/<filename>`, where `dir` is the directory the bundler would write it to, so the `sources` of its map resolve. The runner keeps the map, and `getSourceMap(file)` hands it to a stack-trace mapper (for example Vite's `sourcemapInterceptor.retrieveSourceMap`). Node does not apply inline maps of `vm` scripts itself.
4. **`import.meta` belongs to the module, not the payload.** `import.meta` becomes `__rolldown_runtime__.importMeta(__rolldown_module_id__)`. The runner builds `url`, `filename`, `dirname` and `resolve` from the module's stable id and its root (the bundler's `cwd`). `import.meta.hot` keeps its own rewrite.
5. **Mocking is the runner's job, not Rolldown's.** Rolldown provides the hooks: registry overrides (`initModule`/`loadExports`), `beforeRun(ids)` (awaited after a graph's payload arrives and before its modules run, and before an external that `import()` loads runs, so a runner can build replacements asynchronously, for example from async mock factories), `reset()` (re-run every bundled module from the factories it holds, without the server; a module whose body threw rethrows that error on every import until it is evicted, as in Node), and the original factory for an "actual" import. Rolldown does not know `vi.mock`. Vitest's mock hoisting (imports turned into `await import()` after the mocks) works as is: each `import()` is a lazy boundary.
6. **Lazy evaluation is opt-in and conservative.** With `devMode.lazyEvaluation`, an import of a module binds to `__rolldown_runtime__.lazyExports(id)`, a namespace that runs the module on first read through `initModule` (so mocks and `reset()` apply), and the importer drops its `initModule` call. That is allowed only when no module in the importee's static closure has side effects, is CommonJS, has top-level await, or has synthesized exports (`HmrAstFinalizer::is_deferrable`). A module that only runs later, or never, then differs only in when it runs, in TDZ errors of a cycle, and in when the load error of an external it imports is thrown (on first read, like any other error of the deferred module). An `export *` source stays eager, because `__reExport` needs its exports.

## Unresolved Questions

- **Mock hoisting costs a round trip per import of a mocking file.** Factories initialize all static dependencies before the module body (ESM order). So a `vi.mock` must turn imports into `import()`, and each one is a lazy boundary. A way to run marked statements before a factory's `initModule` calls would avoid that.
- **Lazy evaluation finds little to defer when most modules have side effects.** On the svelte.dev Vitest suite, 40 of 262 modules qualified and load time did not change measurably. Rolldown's analysis is conservative (an unknown global read is a side effect), and one module with side effects anywhere in a closure keeps the whole closure eager. Tree-shaking is off in dev mode, so the verdict comes from the statement flags (`stmt_infos`), not from `package.json#sideEffects`.
- **Top-level await.** `ModuleRunner.import()` waits for the imported module's async factory. Importers of a TLA module inside the graph still do not wait (the lazy-chunk limitation in [lazy-compilation](../lazy-compilation/implementation.md)).
- **CommonJS globals.** `require` of an external, and `__dirname`/`__filename` in a bundled CommonJS module, are not rewritten.
- **Resolving externals.** `importNative` imports an external as an `import` in a file at the root would (ESM conditions, through `vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER`, still experimental in Node.js). A test runner can override it with its own rules (inlining, conditions).
- **A module id outside the root** has a stable id that `toStableId` does not produce.

## Related

- [lazy-compilation/implementation.md](../lazy-compilation/implementation.md): the payload this builds on
- [hmr/design.md](../hmr/design.md): factories and the registry
- `crates/rolldown_plugin_hmr/src/runtime/module-runner.js`: the runner
- `packages/rolldown/tests/dev/dev-module-runner.test.ts`: one payload per graph, `import.meta`, externals, `reset()`, and a mocking subclass
