#[cfg(feature = "deserialize_bundler_options")]
use schemars::JsonSchema;
#[cfg(feature = "deserialize_bundler_options")]
use serde::Deserialize;

#[derive(Debug, Default, Clone)]
#[cfg_attr(
  feature = "deserialize_bundler_options",
  derive(Deserialize, JsonSchema),
  serde(rename_all = "camelCase", deny_unknown_fields)
)]
pub struct DevModeOptions {
  /// Custom dev mode runtime implementation.
  pub implement: Option<String>,
  /// Enable lazy compilation for dynamic imports.
  pub lazy: Option<bool>,
  /// Call the `hotUpdate` plugin hook. Off by default. The `hotUpdate` dev option also turns it on.
  pub hot_update: Option<bool>,
  /// Render payloads for a module runner on a server runtime instead of a browser: externals
  /// load through `__rolldown_runtime__.loadExternal` and the registry, and `import.meta` is
  /// created per module. See internal-docs/module-runner/design.md.
  pub module_runner: Option<bool>,
  /// With `module_runner`: an import of a module that, with its whole static closure, has no side
  /// effects reads it through `__rolldown_runtime__.lazyExports(id)`, so the module runs when one
  /// of its exports is first read. See internal-docs/module-runner/design.md.
  pub lazy_evaluation: Option<bool>,
}
