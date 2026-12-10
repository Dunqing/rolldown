import { getDevWatchOptionsForCi } from '@rolldown/test-dev-server';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dev } from 'rolldown/experimental';
import { expect, test, vi } from 'vitest';

const TEST_TIMEOUT = 60_000;

// `experimental.devMode.moduleRunner` + `rolldown/experimental/module-runner`.
// See internal-docs/module-runner/design.md.

function writeFixture(files: Record<string, string>) {
  const dir = path.join(
    import.meta.dirname,
    'temp',
    `dev-module-runner-${crypto.randomUUID().slice(0, 8)}`,
  );
  for (const [name, code] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), code);
  }
  return dir;
}

async function setup(
  files: Record<string, string>,
  entries: string[],
  onFinished: any,
  devMode: Record<string, boolean> = {},
  plugins: any[] = [],
) {
  const updates: any[] = [];
  const dir = writeFixture({
    ...files,
    // The runner imports these files through lazy boundaries, so the build must see them.
    'entry.js': entries.map((e) => `import('./${e}');`).join('\n'),
  });
  const engine = await dev(
    {
      input: path.join(dir, 'entry.js'),
      cwd: dir,
      platform: 'node',
      plugins,
      experimental: { devMode: { lazy: true, moduleRunner: true, ...devMode } },
    },
    { dir: path.join(dir, 'dist'), sourcemap: true },
    {
      watch: getDevWatchOptionsForCi(),
      onHmrUpdates(result) {
        if (!(result instanceof Error)) updates.push(result.update);
      },
    },
  );
  onFinished(async () => {
    await engine.close();
    if (!process.env.CI) fs.rmSync(dir, { recursive: true, force: true });
  });
  await engine.run();
  const { ModuleRunner } = await import('rolldown/experimental/module-runner');
  const payloads: string[] = [];
  // The engine is the transport; this one also records the payloads.
  const transport = {
    async renderPatch(query: string) {
      const out = await engine.renderPatch(query);
      if (out.type === 'Patch') payloads.push(out.code);
      return out;
    },
    async renderModuleRunnerEntry(file: string, query: string) {
      const out = await engine.renderModuleRunnerEntry(file, query);
      if (out.type === 'Patch') payloads.push(out.code);
      return out;
    },
  };
  return { dir, engine, ModuleRunner, transport, payloads, updates };
}

test(
  'one payload per graph, per-module import.meta, externals through the registry, reset',
  { timeout: TEST_TIMEOUT },
  async ({ onTestFinished }) => {
    const { dir, ModuleRunner, transport, payloads } = await setup(
      {
        'a.test.js': `
          import { greet } from './greet.js';
          import { url, dirname } from './nested/meta.js';
          import { runs } from './counter.js';
          import { basename } from 'node:path';
          export default { greeting: greet('a'), url, dirname, runs, base: basename('/x/y.js') };
        `,
        'b.test.js': `
          import { greet } from './greet.js';
          export default greet('b');
        `,
        'greet.js': `export const greet = (n) => 'hello ' + n;`,
        'counter.js': `globalThis.__counterRuns = (globalThis.__counterRuns ?? 0) + 1; export const runs = globalThis.__counterRuns;`,
        'nested/meta.js': `export const url = import.meta.url; export const dirname = import.meta.dirname;`,
      },
      ['a.test.js', 'b.test.js'],
      onTestFinished,
    );
    (globalThis as any).__counterRuns = 0;
    // `outDir` comes from the engine's first answer.
    const runner = new ModuleRunner({ transport, root: dir });

    const a = (await runner.import(path.join(dir, 'a.test.js'))).default;
    expect(a.greeting).toBe('hello a');
    // import.meta is the module's own, not the payload's.
    expect(a.url).toBe(pathToFileURL(path.join(dir, 'nested/meta.js')).href);
    expect(a.dirname).toBe(path.join(dir, 'nested'));
    expect(a.base).toBe('y.js');
    expect(a.runs).toBe(1);

    // The payload's source map is kept under the file name the payload runs as, with sources
    // relative to the output directory.
    const file = [...runner.sourceMaps.keys()][0];
    expect(path.dirname(file)).toBe(path.join(dir, 'dist'));
    const { map } = runner.getSourceMap(file)!;
    const sources = JSON.parse(map).sources.map((s: string) => path.resolve(path.dirname(file), s));
    expect(sources).toContain(path.join(dir, 'greet.js'));
    expect(sources).toContain(path.join(dir, 'a.test.js'));

    // One payload carries the whole static graph; externals load through the runtime.
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatch(/registerFactory\("greet\.js"/);
    expect(payloads[0]).toMatch(/registerFactory\("nested\/meta\.js"/);
    expect(payloads[0]).toContain(
      'await __rolldown_runtime__.loadExternal("node:path", "a.test.js")',
    );
    expect(payloads[0]).not.toMatch(/import \* as/);
    expect(payloads[0]).not.toContain('import.meta');

    // A second graph leaves out what this runner holds.
    expect((await runner.import(path.join(dir, 'b.test.js'))).default).toBe('hello b');
    expect(payloads).toHaveLength(2);
    expect(payloads[1]).toMatch(/registerFactory\("b\.test\.js"/);
    expect(payloads[1]).not.toMatch(/registerFactory\("greet\.js"/);

    // reset(): modules run again, from the factories the runner holds, without the server.
    runner.reset();
    const again = (await runner.import(path.join(dir, 'a.test.js'))).default;
    expect(again.runs).toBe(2);
    expect(payloads).toHaveLength(2);
  },
);

test(
  'a runner subclass mocks a bundled module and a builtin, with importActual',
  { timeout: TEST_TIMEOUT },
  async ({ onTestFinished }) => {
    const { dir, ModuleRunner, transport, payloads } = await setup(
      {
        // The shape Vitest's mock hoisting produces: mocks first, then the imports as
        // `await import()`, so the mocks are registered before the modules run.
        'mocked.test.js': `
          __mock('greet.js', async () => ({ greet: (n) => 'mocked ' + n }));
          __mock('node:fs', () => ({ existsSync: () => 'fake' }));
          const { useBoth } = await import('./uses.js');
          const actual = __importActual('greet.js');
          export default { ...useBoth(), actual: actual.greet('x') };
        `,
        'uses.js': `
          import { greet } from './greet.js';
          import { existsSync } from 'node:fs';
          export const useBoth = () => ({ greeting: greet('m'), exists: existsSync('/') });
        `,
        'greet.js': `export const greet = (n) => 'hello ' + n;`,
      },
      ['mocked.test.js'],
      onTestFinished,
    );

    class MockingRunner extends ModuleRunner {
      mocks = new Map<string, () => any>();
      prepared = new Map<string, any>();
      beforeRunCalls: string[][] = [];
      // Mock factories may be async: build their exports before the modules run.
      override async beforeRun(ids: string[]) {
        this.beforeRunCalls.push(ids);
        for (const id of [...ids, ...this.externals.keys()]) {
          const mock = this.mocks.get(id);
          if (mock && !this.moduleCache.has(id)) this.prepared.set(id, await mock());
        }
      }
      override initModule(id: string) {
        if (this.prepared.has(id) && !this.moduleCache.has(id)) {
          this.registerModule(id, { exports: this.prepared.get(id) });
        }
        return super.initModule(id);
      }
      importActual(id: string) {
        const actualId = `${id}?actual`;
        if (!this.moduleCache.has(actualId)) {
          const factory = this.factories.get(id);
          if (factory) factory(actualId);
          else this.registerModule(actualId, { exports: this.externals.get(id) });
        }
        return this.loadExports(actualId);
      }
    }
    const runner = new MockingRunner({ transport, root: dir });
    (globalThis as any).__mock = (id: string, factory: () => any) => runner.mocks.set(id, factory);
    (globalThis as any).__importActual = (id: string) => runner.importActual(id);
    onTestFinished(() => {
      delete (globalThis as any).__mock;
      delete (globalThis as any).__importActual;
    });

    const out = (await runner.import(path.join(dir, 'mocked.test.js'))).default;
    expect(out).toEqual({ greeting: 'mocked m', exists: 'fake', actual: 'hello x' });
    // The test file's `await import()` is a lazy boundary: a second payload.
    expect(payloads).toHaveLength(2);
    // `beforeRun` saw the modules of each graph before they ran.
    expect(runner.beforeRunCalls).toEqual([['mocked.test.js'], ['uses.js', 'greet.js']]);
  },
);

test(
  'an edit reaches the runner through the push it forwards',
  { timeout: TEST_TIMEOUT },
  async ({ onTestFinished }) => {
    const { dir, ModuleRunner, transport, payloads, updates } = await setup(
      {
        'a.test.js': `import { greet } from './greet.js'; export default greet('a');`,
        'greet.js': `export const greet = (n) => 'hello ' + n;`,
      },
      ['a.test.js'],
      onTestFinished,
    );
    const runner = new ModuleRunner({ transport, root: dir, outDir: path.join(dir, 'dist') });
    const file = path.join(dir, 'a.test.js');
    expect((await runner.import(file)).default).toBe('hello a');

    fs.writeFileSync(path.join(dir, 'greet.js'), `export const greet = (n) => 'bye ' + n;`);
    await vi.waitFor(() => expect(updates.some((u) => u.type === 'Changed')).toBe(true), {
      timeout: 10_000,
    });
    const update = updates.find((u) => u.type === 'Changed');
    expect(update.staleIds).toContain('greet.js');
    // The host forwards the push like to any client: the old factory is dropped.
    runner.markStale(update.staleIds, update.gen);
    runner.reset();
    expect((await runner.import(file)).default).toBe('bye a');
    // The pull carries only the module the runner lacks.
    expect(payloads).toHaveLength(2);
    expect(payloads[1]).toMatch(/registerFactory\("greet\.js"/);
    expect(payloads[1]).not.toMatch(/registerFactory\("a\.test\.js"/);

    // A payload's source map is kept while code from it can run: the first payload is released
    // once its last factory is dropped and the modules it ran are evicted.
    expect(runner.sourceMaps.size).toBe(2);
    runner.reset();
    runner.markStale(['a.test.js'], update.gen);
    expect(runner.sourceMaps.size).toBe(1);
  },
);

test(
  'externals resolve from their importer; CommonJS globals; uninitialized export reads',
  { timeout: TEST_TIMEOUT },
  async ({ onTestFinished }) => {
    const { dir, ModuleRunner, transport } = await setup(
      {
        // `dep` is installed only in `pkg`, as a devDependency of a workspace package is.
        'pkg/node_modules/dep/package.json': `{ "name": "dep", "type": "module", "exports": "./index.js" }`,
        'pkg/node_modules/dep/index.js': `export default 'dep';`,
        'pkg/uses-dep.js': `import dep from 'dep'; export default dep;`,
        'root-dep.js': `import dep from 'dep'; export default dep;`,
        'globals.test.js': `
          import cjs from './cjs.cjs';
          export const esm = [typeof require, typeof (__filename), typeof __dirname];
          export const esmFile = typeof __filename === 'string' ? __filename : undefined;
          export const read = () => __dirname;
          export const sep = () => require('node:path').sep;
          export { cjs };
          export const topLevelThis = this;
        `,
        'cjs.cjs': `module.exports = { file: __filename, dir: __dirname, sep: require('node:path').sep, optional: require?.('node:path').sep, bundled: require?.('virtual-bundled'), isExports: this === exports };`,
        // b -> a -> b: a reads b's binding before b's body declared it.
        'cycle.test.js': `import './b.js'; import { seen } from './a.js'; export default seen;`,
        'a.js': `import { bConst } from './b.js'; export const seen = [bConst];`,
        'b.js': `import './a.js'; export const bConst = 1;`,
      },
      ['root-dep.js', 'pkg/uses-dep.js', 'globals.test.js', 'cycle.test.js'],
      onTestFinished,
      {},
      [
        {
          name: 'external-dep',
          resolveId: (id: string) => (id === 'dep' ? { id, external: true } : null),
        },
        {
          // Only the bundler can load it: Node would not find it.
          name: 'virtual-bundled',
          resolveId: (id: string) => (id === 'virtual-bundled' ? '\0virtual-bundled' : null),
          load: (id: string) => (id === '\0virtual-bundled' ? `module.exports = 'bundled';` : null),
        },
      ],
    );
    const runner = new ModuleRunner({ transport, root: dir });
    // From the importer's file: the root has no `dep`, `pkg` has. The first load does not decide
    // for the other importer.
    expect((await runner.import(path.join(dir, 'pkg/uses-dep.js'))).default).toBe('dep');
    await expect(runner.import(path.join(dir, 'root-dep.js'))).rejects.toThrow(
      /Cannot find package 'dep'/,
    );

    // A CommonJS module always has its own `require`, `__filename` and `__dirname`; an ES module
    // has them only with `commonJsGlobalsInEsm`.
    const globals = await runner.import(path.join(dir, 'globals.test.js'));
    expect(globals.cjs).toEqual({
      file: path.join(dir, 'cjs.cjs'),
      dir,
      sep: path.sep,
      optional: path.sep,
      // `require?.()` of a bundled module goes to the registry, as `require()` does.
      bundled: 'bundled',
      isExports: true,
    });
    // Top-level `this` of an ES module is `undefined`, unless the runner makes it `globalThis`.
    expect(globals.topLevelThis).toBeUndefined();
    expect(globals.esm).toEqual(['undefined', 'undefined', 'undefined']);
    expect(globals.read).toThrow(new ReferenceError('__dirname is not defined'));
    const withGlobals = new ModuleRunner({ transport, root: dir, commonJsGlobalsInEsm: true });
    const esm = await withGlobals.import(path.join(dir, 'globals.test.js'));
    expect(esm.esm).toEqual(['function', 'string', 'string']);
    expect(esm.esmFile).toBe(path.join(dir, 'globals.test.js'));
    expect(esm.read()).toBe(dir);
    expect(esm.sep()).toBe(path.sep);
    const withGlobalThis = new ModuleRunner({
      transport,
      root: dir,
      globalThisAsTopLevelThis: true,
    });
    const withThis = await withGlobalThis.import(path.join(dir, 'globals.test.js'));
    expect(withThis.topLevelThis).toBe(globalThis);
    expect(withThis.cjs.isExports).toBe(true);

    // Reading an export before its declaration ran throws, as in Node, unless the runner reads it
    // as `undefined`, as Vite's SSR transform does.
    await expect(runner.import(path.join(dir, 'cycle.test.js'))).rejects.toThrow(
      /Cannot access 'bConst' before initialization/,
    );
    const lenient = new ModuleRunner({
      transport,
      root: dir,
      uninitializedExportsAsUndefined: true,
    });
    expect((await lenient.import(path.join(dir, 'cycle.test.js'))).default).toEqual([undefined]);
  },
);

test(
  'two importers that resolve one bare specifier to different copies get their own copy',
  { timeout: TEST_TIMEOUT },
  async ({ onTestFinished }) => {
    const dep = (version: string) => ({
      [`${version}/node_modules/dep/package.json`]: `{ "name": "dep", "type": "module", "exports": "./index.js" }`,
      [`${version}/node_modules/dep/index.js`]: `export const version = '${version}';`,
    });
    const { dir, ModuleRunner, transport } = await setup(
      {
        // Two workspace packages with their own version of `dep`, as pnpm installs them.
        ...dep('v1'),
        ...dep('v2'),
        'v1/uses.js': `import { version } from 'dep'; export { version }; export const later = () => import('dep');`,
        'v1/nested/uses.js': `import { version } from 'dep'; export { version };`,
        'v2/uses.js': `import { version } from 'dep'; export { version }; export const later = () => import('dep');`,
        'v2/re-export.js': `export * from 'dep';`,
        // Neither directory has `dep` yet.
        'm1/load.js': `export const load = () => import('dep');`,
        'm2/load.js': `export const load = () => import('dep');`,
        'copies.test.js': `
          import * as v1 from './v1/uses.js';
          import * as v1Nested from './v1/nested/uses.js';
          import * as v2 from './v2/uses.js';
          import * as v2ReExport from './v2/re-export.js';
          export { v1, v1Nested, v2, v2ReExport };
          export { load as m1 } from './m1/load.js';
          export { load as m2 } from './m2/load.js';
        `,
      },
      ['copies.test.js'],
      onTestFinished,
      {},
      [
        {
          name: 'external-dep',
          resolveId: (id: string) => (id === 'dep' ? { id, external: true } : null),
        },
      ],
    );
    const entry = path.join(dir, 'copies.test.js');
    const runner = new ModuleRunner({ transport, root: dir });
    const out = await runner.import(entry);
    expect(out.v1.version).toBe('v1');
    expect(out.v1Nested.version).toBe('v1');
    expect(out.v2.version).toBe('v2');
    expect(out.v2ReExport.version).toBe('v2');
    expect((await out.v1.later()).version).toBe('v1');
    expect((await out.v2.later()).version).toBe('v2');

    // One registry key per copy: importers that get the same module from Node share it.
    const v1Key = runner.externalKey('dep', 'v1/uses.js');
    const v2Key = runner.externalKey('dep', 'v2/uses.js');
    expect(runner.externalKey('dep', 'v1/nested/uses.js')).toBe(v1Key);
    expect(v2Key).not.toBe(v1Key);
    expect(runner.externals.size).toBe(2);
    expect(runner.externalSources.get(v2Key)?.id).toBe('dep');

    // A failed load is its directory's own: once `dep` is installed in one directory, an
    // `import()` there tries again and gets that copy, and the other directory still fails.
    await expect(out.m1()).rejects.toThrow(/Cannot find package 'dep'/);
    await expect(out.m2()).rejects.toThrow(/Cannot find package 'dep'/);
    for (const [name, code] of Object.entries(dep('m1'))) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), code);
    }
    expect((await out.m1()).version).toBe('m1');
    await expect(out.m2()).rejects.toThrow(/Cannot find package 'dep'/);

    // reset() keeps every copy loaded.
    runner.reset();
    const again = await runner.import(entry);
    expect([again.v1.version, again.v2.version]).toEqual(['v1', 'v2']);
    expect(runner.externals.size).toBe(3);

    // A runner replaces one copy and leaves the other (a mock of the file one importer resolves).
    class ReplacingRunner extends ModuleRunner {
      override initModule(id: string) {
        const source = this.externalSources.get(id);
        if (source?.importer?.startsWith('v2/') && !this.moduleCache.has(id)) {
          this.registerModule(id, { exports: { version: 'mocked' } });
        }
        return super.initModule(id);
      }
    }
    const mocked = await new ReplacingRunner({ transport, root: dir }).import(entry);
    expect([mocked.v1.version, mocked.v1Nested.version, mocked.v2.version]).toEqual([
      'v1',
      'v1',
      'mocked',
    ]);
    expect((await mocked.v2.later()).version).toBe('mocked');
  },
);

test(
  'the path entry adds a module the graph does not hold, and only on a module runner engine',
  { timeout: TEST_TIMEOUT },
  async ({ onTestFinished }) => {
    const files = {
      'a.test.js': `export default 1;`,
      // No entry imports these.
      'outside.js': `import { value } from './outside-dep.js'; export default value;`,
      'outside-dep.js': `export const value = 2;`,
    };
    const { dir, engine, ModuleRunner, transport, payloads, updates } = await setup(
      files,
      ['a.test.js'],
      onTestFinished,
    );
    const runner = new ModuleRunner({ transport, root: dir });
    expect((await runner.import(path.join(dir, 'outside.js'))).default).toBe(2);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatch(/registerFactory\("outside-dep\.js"/);
    // A second runner pulls it as a module of the graph now.
    const second = new ModuleRunner({ transport, root: dir });
    expect((await second.import(path.join(dir, 'outside.js'))).default).toBe(2);
    // It gets edits like any module of the graph.
    fs.writeFileSync(path.join(dir, 'outside-dep.js'), `export const value = 3;`);
    await vi.waitFor(() => expect(updates.some((u) => u.type === 'Changed')).toBe(true), {
      timeout: 10_000,
    });
    const fresh = new ModuleRunner({ transport, root: dir });
    expect((await fresh.import(path.join(dir, 'outside.js'))).default).toBe(3);
    await expect(engine.renderModuleRunnerEntry(path.join(dir, 'missing.js'), '')).rejects.toThrow(
      /is not in the module graph and cannot be added to it/,
    );
    const plain = await setup(files, ['a.test.js'], onTestFinished, { moduleRunner: false });
    await expect(
      plain.engine.renderModuleRunnerEntry(path.join(plain.dir, 'a.test.js'), ''),
    ).rejects.toThrow(/needs `experimental.devMode.moduleRunner: true`/);
    await expect(plain.engine.resolveDynamicImport('./outside.js', 'a.test.js')).rejects.toThrow(
      /needs `experimental.devMode.moduleRunner: true`/,
    );
  },
);

test(
  'lazy evaluation: a module whose static closure has no side effects runs on first read',
  { timeout: TEST_TIMEOUT },
  async ({ onTestFinished }) => {
    const { dir, ModuleRunner, transport, payloads, updates } = await setup(
      {
        'lazy.test.js': `
          import { used } from './used.js';
          import { unused } from './unused.js';
          import { pure } from './imports-effect.js';
          import './effect.js';
          export const read = () => used;
        `,
        'used.js': `export const used = 'used';`,
        'unused.js': `export const unused = 'unused';`,
        // No side effects of its own, but it imports a module that has some.
        'imports-effect.js': `import './effect.js'; export const pure = 1;`,
        'effect.js': `globalThis.__effectRuns = (globalThis.__effectRuns ?? 0) + 1;`,
      },
      ['lazy.test.js'],
      onTestFinished,
      { lazyEvaluation: true },
    );
    (globalThis as any).__effectRuns = 0;
    const runner = new ModuleRunner({ transport, root: dir });
    const mod = await runner.import(path.join(dir, 'lazy.test.js'));

    expect(payloads[0]).toContain('__rolldown_runtime__.lazyExports("used.js")');
    expect(payloads[0]).toContain('__rolldown_runtime__.lazyExports("unused.js")');
    expect(payloads[0]).toContain('__rolldown_runtime__.initModule("imports-effect.js")');
    // Side effects run at import, in order.
    expect((globalThis as any).__effectRuns).toBe(1);
    expect(runner.isExecuted('effect.js')).toBe(true);
    expect(runner.isExecuted('imports-effect.js')).toBe(true);
    // Modules without side effects wait for their first read.
    expect(runner.isExecuted('used.js')).toBe(false);
    expect(runner.isExecuted('unused.js')).toBe(false);
    expect(mod.read()).toBe('used');
    expect(runner.isExecuted('used.js')).toBe(true);
    expect(runner.isExecuted('unused.js')).toBe(false);

    // The verdict reads the importee's closure, so it is part of the importer's render cache key:
    // when a dep of `unused.js` gains side effects, a new runner gets `lazy.test.js` rendered
    // again, although its own source did not change. (Debug builds also render every cache hit
    // again and compare it.)
    fs.writeFileSync(path.join(dir, 'unused.js'), `import './effect.js'; export const unused = 1;`);
    await vi.waitFor(() => expect(updates.some((u) => u.type === 'Changed')).toBe(true), {
      timeout: 10_000,
    });
    const fresh = new ModuleRunner({ transport, root: dir });
    await fresh.import(path.join(dir, 'lazy.test.js'));
    expect(payloads.at(-1)).toContain('__rolldown_runtime__.initModule("unused.js")');
  },
);

test(
  'an external that fails to load throws only when it runs, so a runner can replace it',
  { timeout: TEST_TIMEOUT },
  async ({ onTestFinished }) => {
    const { dir, engine, ModuleRunner, transport } = await setup(
      {
        'mocked.test.js': `import { value } from '#virtual/missing'; export const read = () => value;`,
        'unmocked.test.js': `import { value } from './shared.js'; export const read = () => value;`,
        'unmocked-2.test.js': `import { value } from './shared.js'; export const read = () => value;`,
        'shared.js': `export { value } from '#virtual/missing';`,
        // what Vitest's mock hoisting turns an import into
        'dynamic.test.js': `export const read = async () => (await import('#virtual/missing')).value;`,
      },
      ['mocked.test.js', 'unmocked.test.js', 'unmocked-2.test.js', 'dynamic.test.js'],
      onTestFinished,
      {},
      // What a test runner adds: an import that does not resolve is left to the runtime.
      [
        {
          name: 'unresolved-to-runtime',
          resolveId: (id: string) => (id.startsWith('#virtual/') ? { id, external: true } : null),
        },
      ],
    );
    // Replacements are prepared in `beforeRun`, as a test runner prepares mocks. `ids` has the
    // bundled modules of a graph; its externals are in `externals` / `externalErrors`.
    class ReplacingRunner extends ModuleRunner {
      replacements = new Map<string, any>();
      prepared = new Map<string, any>();
      override async beforeRun(ids: string[]) {
        for (const id of [...ids, ...this.externalErrors.keys()]) {
          if (this.replacements.has(id)) this.prepared.set(id, this.replacements.get(id));
        }
      }
      override initModule(id: string) {
        if (this.prepared.has(id) && !this.moduleCache.has(id)) {
          this.registerModule(id, { exports: this.prepared.get(id) });
        }
        return super.initModule(id);
      }
    }
    const mocked = new ReplacingRunner({ transport, root: dir });
    mocked.replacements.set('#virtual/missing', { value: 42 });
    expect((await mocked.import(path.join(dir, 'mocked.test.js'))).read()).toBe(42);

    const dynamic = new ReplacingRunner({ transport, root: dir });
    const { read } = await dynamic.import(path.join(dir, 'dynamic.test.js'));
    // registered after the importing module ran, before the `import()`
    dynamic.replacements.set('#virtual/missing', { value: 43 });
    expect(await read()).toBe(43);

    const unmocked = new ReplacingRunner({ transport, root: dir });
    await expect(unmocked.import(path.join(dir, 'unmocked.test.js'))).rejects.toThrow(
      /#virtual\/missing/,
    );
    expect(unmocked.externalErrors.has('#virtual/missing')).toBe(true);
    // a module that threw keeps throwing, not handing out what it registered before
    await expect(unmocked.import(path.join(dir, 'unmocked-2.test.js'))).rejects.toThrow(
      /#virtual\/missing/,
    );
    await engine.close();
  },
);

test(
  'import() with a specifier computed at runtime resolves from the importer, through the bundler',
  { timeout: TEST_TIMEOUT },
  async ({ onTestFinished }) => {
    const { dir, engine, ModuleRunner, transport, payloads } = await setup(
      {
        'computed.test.js': `export { load } from './nested/loader.js'; export * as shared from './nested/shared.js';`,
        'nested/shared.js': `export const value = 'shared';`,
        // Each specifier resolves only from `nested/`, not from the payload's directory.
        'nested/loader.js': `export const load = (specifier) => import(specifier);`,
        'nested/target.js': `export const value = 'target';`,
        'nested/tla.js': `await new Promise((r) => setTimeout(r, 50)); export const value = 'tla';`,
        'nested/tla-throws.js': `await new Promise((_, reject) => setTimeout(() => reject(new Error('tla failed')), 10)); export const value = 1;`,
        'nested/package.json': `{ "imports": { "#inner": "./inner.js" } }`,
        'nested/inner.js': `export const value = 'inner';`,
        'nested/legacy.cjs': `module.exports = { value: 'cjs' };`,
        'nested/node_modules/only-here/package.json': `{ "name": "only-here", "type": "module", "exports": "./index.js" }`,
        'nested/node_modules/only-here/index.js': `export const value = 'only-here';`,
      },
      ['computed.test.js'],
      onTestFinished,
      {},
      [
        {
          // What a test runner's `external` does: the resolved package stays external.
          name: 'external-package',
          async resolveId(this: any, id: string, importer: string) {
            if (id !== 'only-here') return null;
            const resolved = await this.resolve(id, importer, { skipSelf: true });
            return resolved && { id: resolved.id, external: true };
          },
        },
      ],
    );
    const runner = new ModuleRunner({
      transport: {
        ...transport,
        resolveDynamicImport: (specifier: string, importer: string) =>
          engine.resolveDynamicImport(specifier, importer),
      },
      root: dir,
    });
    const { load, shared } = await runner.import(path.join(dir, 'computed.test.js'));
    expect(payloads[0]).toContain('__rolldown_runtime__.dynamicImport(specifier, ');

    // A relative path to a module that nothing imports: one payload, like a lazy `import()`.
    expect((await load('./' + 'target.js')).value).toBe('target');
    expect(payloads).toHaveLength(2);
    expect(payloads[1]).toMatch(/registerFactory\("nested\/target\.js"/);
    const target = await load('./target.js');
    // An absolute path and a `file:` URL load the same module through the runner, not natively.
    expect(await load(path.join(dir, 'nested/target.js'))).toBe(target);
    expect(await load(pathToFileURL(path.join(dir, 'nested/target.js')).href)).toBe(target);
    expect(payloads).toHaveLength(2);
    // A module of the static graph: the instance a test spies on, not a second, native one.
    expect(await load(pathToFileURL(path.join(dir, 'nested/shared.js')).href)).toBe(shared);
    expect(payloads).toHaveLength(2);
    // Like `import()`, it waits for the body of a module with top-level await.
    expect((await load('./tla.js')).value).toBe('tla');
    // A body that threw rejects every import, not only the first one.
    await expect(load('./tla-throws.js')).rejects.toThrow('tla failed');
    await expect(load('./tla-throws.js')).rejects.toThrow('tla failed');
    // A package import of the importer's package.
    expect((await load('#inner')).value).toBe('inner');
    // CommonJS interop as for a static `import()` in the importer.
    expect((await load('./legacy.cjs')).default).toEqual({ value: 'cjs' });
    // An external goes through the registry, loaded from where the bundler resolved it.
    expect((await load('only-here')).value).toBe('only-here');
    expect(runner.externals.has(path.join(dir, 'nested/node_modules/only-here/index.js'))).toBe(
      true,
    );
    await expect(load('./missing.js')).rejects.toThrow(/missing\.js/);
  },
);

for (const lazyEvaluation of [false, true]) {
  test(
    `exports are configurable, so a test runner can spy on them (lazyEvaluation: ${lazyEvaluation})`,
    { timeout: TEST_TIMEOUT },
    async ({ onTestFinished }) => {
      const { dir, ModuleRunner, transport } = await setup(
        {
          'spy.test.js': `
            import * as math from './math.js';
            import { double, triple } from './uses-math.js';
            export { math, double, triple };
          `,
          'uses-math.js': `
            import { add, mul } from './math.js';
            export const double = (n) => add(n, n);
            export const triple = (n) => mul(n, 3);
          `,
          'math.js': `export const add = (a, b) => a + b; export * from './mul.js';`,
          'mul.js': `export const mul = (a, b) => a * b;`,
        },
        ['spy.test.js'],
        onTestFinished,
        { lazyEvaluation },
      );
      const runner = new ModuleRunner({ transport, root: dir });
      const { math, double, triple } = await runner.import(path.join(dir, 'spy.test.js'));
      expect(Object.getOwnPropertyDescriptor(math, 'add')?.configurable).toBe(true);
      const add = vi.spyOn(math, 'add').mockReturnValue(100);
      // a re-exported binding (`export *`)
      vi.spyOn(math, 'mul').mockReturnValue(200);
      expect(double(2)).toBe(100);
      expect(triple(2)).toBe(200);
      expect(add).toHaveBeenCalledWith(2, 2);
    },
  );
}

test(
  'a run that reset() evicted during its top-level await leaves the next run alone',
  { timeout: TEST_TIMEOUT },
  async ({ onTestFinished }) => {
    const { dir, ModuleRunner, transport } = await setup(
      {
        'tla.test.js': `
          const run = (globalThis.__tlaRuns = (globalThis.__tlaRuns ?? 0) + 1);
          await new Promise((r) => setTimeout(r, run === 1 ? 100 : 200));
          if (run === 1) throw new Error('first run');
          export default run;
        `,
      },
      ['tla.test.js'],
      onTestFinished,
    );
    (globalThis as any).__tlaRuns = 0;
    const runner = new ModuleRunner({ transport, root: dir });
    const file = path.join(dir, 'tla.test.js');
    const first = runner.import(file).catch((error) => error);
    await vi.waitFor(() => expect((globalThis as any).__tlaRuns).toBe(1), { interval: 1 });
    runner.reset();
    const second = runner.import(file);
    expect(await first).toBeInstanceOf(Error);
    expect((await first).message).toBe('first run');
    // The first run's rejection, which settles while the second run waits, is not the second's.
    expect((await second).default).toBe(2);
  },
);

test(
  'an import waits for a dependency whose top-level await an earlier import started',
  { timeout: TEST_TIMEOUT },
  async ({ onTestFinished }) => {
    const { dir, ModuleRunner, transport } = await setup(
      {
        // The first run of x imports y, which imports x: y must not wait for x then.
        'x.test.js': `
          const barrier = globalThis.__tlaBarrier;
          if (!barrier) {
            // A callback that the first run leaves behind, called during the second run.
            const later = new Promise((resolve) => (globalThis.__tlaLater = resolve));
            later
              .then(() => import('./y.test.js'))
              .then((y) => y.seen, (error) => error)
              .then((seen) => (globalThis.__tlaLateSeen = seen));
            await import('./y.test.js');
          }
          else {
            barrier.entered();
            await barrier.promise;
          }
          export const value = 'ready';
        `,
        'y.test.js': `import * as x from './x.test.js'; export const seen = x.value;`,
      },
      ['x.test.js', 'y.test.js'],
      onTestFinished,
    );
    const runner = new ModuleRunner({
      transport,
      root: dir,
      uninitializedExportsAsUndefined: true,
    });
    const x = path.join(dir, 'x.test.js');
    const y = path.join(dir, 'y.test.js');
    await runner.import(x);
    expect((await runner.import(y)).seen).toBeUndefined();

    runner.reset();
    // Not `Promise.withResolvers`: Node 20 has none.
    let release!: () => void;
    let enter!: () => void;
    const barrier = new Promise<void>((resolve) => (release = resolve));
    const entered = new Promise<void>((resolve) => (enter = resolve));
    (globalThis as any).__tlaBarrier = { promise: barrier, entered: enter };
    onTestFinished(() => {
      delete (globalThis as any).__tlaBarrier;
      delete (globalThis as any).__tlaLater;
      delete (globalThis as any).__tlaLateSeen;
    });
    const xDone = runner.import(x);
    await entered;
    // It runs in the first run's store, but that run settled: it waits for the second.
    (globalThis as any).__tlaLater();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect('__tlaLateSeen' in globalThis).toBe(false);
    let ySeen: unknown = 'pending';
    const yDone = runner.import(y).then((mod) => (ySeen = mod.seen));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ySeen).toBe('pending');
    release();
    await Promise.all([xDone, yDone]);
    expect(ySeen).toBe('ready');
    await vi.waitFor(() => expect((globalThis as any).__tlaLateSeen).toBe('ready'));
  },
);
