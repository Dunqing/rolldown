/// How a module runner loads `import(specifier)` with a specifier computed at runtime, resolved
/// from its importer like a static import. See internal-docs/module-runner/design.md.
#[derive(Debug)]
pub enum DynamicImportResolution {
  /// A bundled module: the runner fetches the payload of `proxy_module_id` and runs the module
  /// registered as `stable_id`.
  Bundled {
    stable_id: String,
    proxy_module_id: String,
    /// Whether the importer follows Node's interop for a CommonJS importee (`isNodeMode` of
    /// `requestLazy`).
    is_node_mode: bool,
  },
  /// An external: the runner loads it by `id`, like an external of a static import.
  External { id: String },
}
