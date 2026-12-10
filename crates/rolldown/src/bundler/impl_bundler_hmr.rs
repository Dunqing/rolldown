#[cfg(feature = "experimental")]
use super::{Bundler, HmrMergedModule};
#[cfg(feature = "experimental")]
use crate::hmr::hmr_stage::{HmrStage, HmrStageInput, importee_interop};
#[cfg(feature = "experimental")]
use rolldown_common::{
  ClientHave, DynamicImportResolution, HmrPatch, HmrPullResponse, HmrSession, HmrUpdate,
  ImportAttributes, ImportKind, Module, SharedHmrSession, WatcherChangeKind, is_lazy_proxy,
};
#[cfg(feature = "experimental")]
use rolldown_error::BuildResult;
#[cfg(feature = "experimental")]
use rolldown_utils::indexmap::FxIndexMap;
#[cfg(feature = "experimental")]
use std::sync::Arc;

#[cfg(feature = "experimental")]
impl Bundler {
  #[tracing::instrument(level = "debug", skip_all)]
  /// `last_build_errored` disables the unchanged-output suppression: a recovery
  /// that rebuilds byte-identical output must still reach clients stuck on the
  /// error — see `HmrStage::compute_hmr_update_for_file_changes`.
  pub async fn compute_hmr_update_for_file_changes(
    &mut self,
    changed_file_paths: &FxIndexMap<String, WatcherChangeKind>,
    last_build_errored: bool,
    hot_update_hook_enabled: bool,
  ) -> BuildResult<HmrUpdate> {
    let mut scan_warnings_outcome = crate::HmrScanWarningsOutcome::NotEmitted;
    self
      .compute_hmr_update_for_file_changes_with_outcome(
        changed_file_paths,
        last_build_errored,
        hot_update_hook_enabled,
        &mut scan_warnings_outcome,
      )
      .await
  }

  #[tracing::instrument(level = "debug", skip_all)]
  pub async fn compute_hmr_update_for_file_changes_with_outcome(
    &mut self,
    changed_file_paths: &FxIndexMap<String, WatcherChangeKind>,
    last_build_errored: bool,
    hot_update_hook_enabled: bool,
    scan_warnings_outcome: &mut crate::HmrScanWarningsOutcome,
  ) -> BuildResult<HmrUpdate> {
    let _activity = crate::utils::build_activity::BuildActivity::enter();
    self.hmr_merged_modules.clear();
    let Some(mut hmr_stage) = self.hmr_stage() else {
      return Err(anyhow::format_err!(
        "HMR requires to run at least one bundle before invalidation"
      ))?;
    };
    let result = hmr_stage
      .compute_hmr_update_for_file_changes(
        changed_file_paths,
        last_build_errored,
        hot_update_hook_enabled,
        scan_warnings_outcome,
      )
      .await;
    if result.is_err() {
      self.hmr_merged_modules.clear();
    }
    result
  }

  /// Call right before the scan of the rebuild that follows
  /// `compute_hmr_update_for_file_changes`, in the same hold of the bundler lock. The rebuild also
  /// reads again the files that a failed build queued (`ScanStageCache::pending_build_rescans`).
  /// The HMR update did not merge them, so this records the source and interop that the graph
  /// holds for them now. Then `mark_hmr_merged_modules_read_again` also finds a save to one of
  /// them that no update named.
  ///
  /// It skips a module that is already recorded or in `hmr_resend_modules`:
  /// - The record of the HMR update is what its push named.
  /// - The next update stamps a module in `hmr_resend_modules` anyway. Its interop there is the
  ///   one that the clients' importers were rendered against, and a new record would replace it.
  ///
  /// See internal-docs/dev-engine/implementation.md §10.
  pub fn record_pending_build_rescans(&mut self) {
    let Some(snapshot) = self.cache.snapshot() else { return };
    for resolved_id in &self.cache.pending_build_rescans {
      if self.hmr_merged_modules.contains_key(&resolved_id.id)
        || self.hmr_resend_modules.contains_key(&resolved_id.id)
      {
        continue;
      }
      let Some(module) = self
        .cache
        .module_id_to_idx
        .get(&resolved_id.id)
        .and_then(|state| snapshot.module_table.modules[state.idx()].as_normal())
      else {
        continue;
      };
      self.hmr_merged_modules.insert(
        module.id.clone(),
        HmrMergedModule {
          source: module.ecma_view.source.clone(),
          interop: importee_interop(module),
        },
      );
    }
  }

  /// Call after a rebuild that read again the files of the last successful
  /// `compute_hmr_update_for_file_changes`, and the files `record_pending_build_rescans` recorded.
  /// A save that lands between the two reads reaches the graph only through the rebuild, so no
  /// update made it stale. The modules whose source the rebuild changed go to
  /// `hmr_resend_modules`: the next HMR update that changes one of them stamps it even when its
  /// output equals the graph's. See internal-docs/dev-engine/implementation.md §10.
  pub fn mark_hmr_merged_modules_read_again(&mut self) {
    let merged = std::mem::take(&mut self.hmr_merged_modules);
    let Some(snapshot) = self.cache.snapshot() else { return };
    for (id, merged) in merged {
      let read_again = self
        .cache
        .module_id_to_idx
        .get(&id)
        .and_then(|state| snapshot.module_table.modules[state.idx()].as_normal())
        .is_some_and(|module| module.ecma_view.source != merged.source);
      if read_again {
        self.hmr_resend_modules.insert(id, merged.interop);
      }
    }
  }

  /// Answers a client's pull, and compiles the lazy routes it asks for that are not in the graph
  /// yet. `merged` becomes `true` once such a compile merges into the graph, also when a later
  /// step fails. See `HmrStage::render_patch`.
  ///
  /// `module_runner_entry` is set only for the host's pull of a module runner entry
  /// (`DevEngine::render_module_runner_entry`): only that pull may scan a proxy that
  /// `resolve_dynamic_import` handed out. See internal-docs/module-runner/design.md.
  pub async fn render_patch(
    &mut self,
    have: &ClientHave,
    module_runner_entry: bool,
    merged: &mut bool,
  ) -> BuildResult<HmrPullResponse<HmrPatch>> {
    let _activity = crate::utils::build_activity::BuildActivity::enter();
    let lazy_ctx = self.lazy_compilation_context.clone();
    let Some(mut hmr_stage) = self.hmr_stage() else {
      return Ok(HmrPullResponse::Reload { reason: "no build has run yet".to_owned() });
    };
    hmr_stage.render_patch(have, lazy_ctx.as_ref(), module_runner_entry, merged).await
  }

  /// Whether the graph of the last successful scan holds the normal module `module_id`.
  pub fn has_normal_module(&self, module_id: &str) -> bool {
    let Some(snapshot) = self.cache.snapshot() else { return false };
    self
      .cache
      .module_id_to_idx
      .get(module_id)
      .is_some_and(|state| snapshot.module_table.modules[state.idx()].is_normal())
  }

  /// Starts a new session with `epoch`. Call it before the first build.
  pub fn set_hmr_epoch(&mut self, epoch: u32) {
    *self.bundle_factory.hmr_session.lock() = HmrSession::new(epoch);
    // Stamps start again at 0, so a cached factory could match a module that changed since.
    self.hmr_render_cache.clear();
  }

  pub fn hmr_session(&self) -> &SharedHmrSession {
    &self.bundle_factory.hmr_session
  }

  /// See `HmrSession::begin_full_reload`.
  pub fn begin_hmr_full_reload(&mut self) {
    self.bundle_factory.hmr_session.lock().begin_full_reload();
    // A full reload follows a graph change that no stamp records, such as a lost update.
    self.hmr_render_cache.clear();
  }

  #[cfg(feature = "testing")]
  pub fn hmr_render_cache_hits_for_testing(&self) -> crate::RenderCacheHits {
    self.hmr_render_cache.hits()
  }

  /// Leaves the graph as a failure after the merge of an HMR update does: with an edit that no
  /// client received.
  #[cfg(feature = "testing")]
  pub fn lose_hmr_update_for_testing(&mut self) {
    self.lost_hmr_update = true;
  }

  /// Resolves `import(specifier)` with a specifier computed at runtime in the module with the
  /// stable id `importer`, as the build resolves a dynamic import: through the `resolveId` hooks,
  /// `external` and the lazy compilation plugin, which gives a bundled module its lazy proxy.
  /// The proxy needs no importer in the graph: a lazy pull of the target scans it
  /// (`HmrStage::lazy_routes`). That opens the #9969 gate for the resolved file, so this must only
  /// be reachable from the host process, never from a network client.
  /// See internal-docs/module-runner/design.md.
  #[expect(
    clippy::needless_pass_by_ref_mut,
    reason = "a future that holds `&Bundler` is not `Send`, and the dev engine spawns it"
  )]
  pub async fn resolve_dynamic_import(
    &mut self,
    specifier: &str,
    importer: &str,
  ) -> BuildResult<DynamicImportResolution> {
    let error = |message: String| -> BuildResult<DynamicImportResolution> {
      Err(vec![anyhow::anyhow!(message).into()].into())
    };
    let module_runner = self
      .bundle_factory
      .options
      .experimental
      .dev_mode
      .as_ref()
      .is_some_and(|dev_mode| dev_mode.module_runner == Some(true));
    if !module_runner {
      return error(
        "`resolveDynamicImport` needs `experimental.devMode.moduleRunner: true`".to_owned(),
      );
    }
    let plugin_driver = self.last_bundle_handle.as_ref().map(|ctx| &ctx.plugin_driver);
    let Some(plugin_driver) = plugin_driver.filter(|_| self.cache.has_snapshot()) else {
      return error(format!(
        "Cannot resolve `{specifier}` from `{importer}`: no successful build is available, so there is no module graph."
      ));
    };
    let modules = &self.cache.get_snapshot().module_table.modules;
    let Some(Module::Normal(importer_module)) =
      self.cache.module_idx_by_stable_id.get(importer).map(|idx| &modules[*idx])
    else {
      return error(format!("Cannot resolve `{specifier}`: no module `{importer}` in the graph."));
    };
    let options = &self.bundle_factory.options;
    let resolved = crate::module_loader::resolve_utils::resolve_id(
      options,
      &self.bundle_factory.resolver,
      plugin_driver,
      &importer_module.originative_resolved_id,
      specifier,
      ImportKind::DynamicImport,
      &ImportAttributes::default(),
      None,
    )
    .await
    .map_err(|err| vec![err.into()])?;
    let resolved = match resolved {
      Ok(resolved) => resolved,
      // Like the build: a bare specifier that nothing resolves is an external. (With lazy
      // compilation, its plugin turns a failed resolution into a hook error first, as in the
      // build.)
      Err(rolldown_resolver::ResolveError::NotFound(..))
        if !rolldown_utils::ecmascript::is_path_like_specifier(specifier) =>
      {
        return Ok(DynamicImportResolution::External { id: specifier.to_string() });
      }
      Err(err) => {
        return error(format!(
          "Cannot find module `{specifier}` imported from `{}`: {err}",
          importer_module.id
        ));
      }
    };
    if resolved.external.is_external() {
      return Ok(DynamicImportResolution::External { id: resolved.id.to_string() });
    }
    let proxy_module_id = resolved.id.as_str();
    let Some(target) = rolldown_common::lazy_proxy_target(proxy_module_id)
      .filter(|_| is_lazy_proxy(proxy_module_id))
    else {
      return error(format!(
        "Cannot load `{specifier}` imported from `{}`: `{proxy_module_id}` is not a lazy proxy (`experimental.devMode.lazy` is required).",
        importer_module.id
      ));
    };
    let stable_id = rolldown_common::ModuleId::new(target).stabilize(&options.cwd).to_string();
    if let Some(ctx) = &self.lazy_compilation_context {
      ctx.mark_as_runtime_entry(&stable_id, proxy_module_id);
    }
    Ok(DynamicImportResolution::Bundled {
      stable_id,
      file: target.to_string(),
      is_node_mode: importer_module.should_consider_node_esm_spec_for_dynamic_import(),
    })
  }

  /// Lets a module runner pull `file`, an absolute path whose module the graph does not hold
  /// (`DevEngine::render_module_runner_entry`), as a module that `import(file)` with no importer
  /// would load: lazy compilation hands out the proxy of that `import()`, recorded like a proxy
  /// that `resolve_dynamic_import` handed out, so the host's next entry pull scans it into the
  /// graph. Only the host calls this, in process, so a client's pull still reaches only modules
  /// of the graph (#9969). See internal-docs/module-runner/design.md.
  #[expect(
    clippy::needless_pass_by_ref_mut,
    reason = "a future that holds `&Bundler` is not `Send`, and the dev engine spawns it"
  )]
  pub async fn add_module_runner_entry(&mut self, file: &str, stable_id: &str) -> BuildResult<()> {
    let error =
      |message: String| -> BuildResult<()> { Err(vec![anyhow::anyhow!(message).into()].into()) };
    let not_in_graph = "is not in the module graph and cannot be added to it";
    let plugin_driver = self.last_bundle_handle.as_ref().map(|ctx| &ctx.plugin_driver);
    let Some(plugin_driver) = plugin_driver.filter(|_| self.cache.has_snapshot()) else {
      return error(format!(
        "`{file}` {not_in_graph}: no successful build is available, so there is no module graph."
      ));
    };
    let Some(lazy_ctx) = &self.lazy_compilation_context else {
      return error(format!("`{file}` {not_in_graph} without `experimental.devMode.lazy`."));
    };
    let options = &self.bundle_factory.options;
    let resolved = match rolldown_plugin::__inner::resolve_id_check_external(
      &self.bundle_factory.resolver,
      plugin_driver,
      file,
      None,
      false,
      ImportKind::DynamicImport,
      None,
      Arc::default(),
      false,
      options,
      &ImportAttributes::default(),
      None,
      &ImportAttributes::default(),
      false,
      None,
    )
    .await
    {
      Ok(Ok(resolved)) if !resolved.external.is_external() => resolved,
      Ok(Ok(_)) => return error(format!("`{file}` {not_in_graph}: it resolves to an external.")),
      Ok(Err(err)) => return error(format!("`{file}` {not_in_graph}: {err}")),
      // Lazy compilation turns a failed resolution into a hook error.
      Err(err) => return error(format!("`{file}` {not_in_graph}: {err:#}")),
    };
    let proxy_module_id = resolved.id.as_str();
    // The runner runs the module registered under the stable id of `file`, so a plugin that
    // resolves the path to another module would leave it waiting.
    let target = rolldown_common::lazy_proxy_target(proxy_module_id)
      .filter(|_| is_lazy_proxy(proxy_module_id))
      .map(|target| rolldown_common::ModuleId::new(target).stabilize(&options.cwd).to_string());
    match target {
      Some(target) if target == stable_id => {
        lazy_ctx.mark_as_runtime_entry(stable_id, proxy_module_id);
        Ok(())
      }
      Some(target) => {
        // For example a path through a symlink, which resolves to the real path.
        error(format!(
          "`{file}` {not_in_graph}: it resolves to another module, `{target}`; import that path instead."
        ))
      }
      None => error(format!(
        "`{file}` {not_in_graph}: it resolves to `{proxy_module_id}`, not to a lazy proxy."
      )),
    }
  }

  /// Whether a module runner may pull `file` (`DevEngine::render_module_runner_entry`): the graph
  /// holds its module or its lazy proxy, or `resolve_dynamic_import` handed out its proxy.
  pub fn is_module_runner_entry(&self, file: &str, stable_id: &str) -> bool {
    self.has_normal_module(file)
      || self.has_normal_module(&format!("{file}?rolldown-lazy=1"))
      || self
        .lazy_compilation_context
        .as_ref()
        .is_some_and(|ctx| ctx.runtime_entry_proxy(stable_id).is_some())
  }

  fn hmr_stage(&mut self) -> Option<HmrStage<'_, rolldown_fs::OsFileSystem>> {
    // HMR partial scans use the shared rayon pool without passing through
    // `BundleFactory::build_bundle`; wait for any deferred drops here too.
    crate::utils::defer_drop::drain();

    let plugin_driver = self.last_bundle_handle.as_ref().map(|ctx| &ctx.plugin_driver)?;
    Some(HmrStage::new(HmrStageInput {
      fs: self.bundle_factory.fs.clone(),
      options: Arc::clone(&self.bundle_factory.options),
      resolver: Arc::clone(&self.bundle_factory.resolver),
      plugin_driver: Arc::clone(plugin_driver),
      cache: &mut self.cache,
      lost_hmr_update: &mut self.lost_hmr_update,
      merged_modules: &mut self.hmr_merged_modules,
      resend_modules: &mut self.hmr_resend_modules,
      persistent_cache: self.bundle_factory.persistent_cache.clone(),
      session: self.bundle_factory.hmr_session.clone(),
      render_cache: &mut self.hmr_render_cache,
    }))
  }
}

#[cfg(all(test, feature = "experimental"))]
mod tests {
  use std::sync::Arc;

  use crate::{Bundler, BundlerOptions, hmr::render_cache::RenderedFactory};

  #[test]
  fn a_new_epoch_clears_the_render_cache() {
    let mut bundler = Bundler::new(BundlerOptions::default()).unwrap();
    let factory = Arc::new(RenderedFactory { code: "x".to_string(), map: None });
    bundler.hmr_render_cache.insert("a.js".into(), 1, 0, factory);
    bundler.set_hmr_epoch(2);
    assert!(bundler.hmr_render_cache.get("a.js", 1, 0).is_none());
  }

  #[test]
  fn a_full_reload_clears_the_render_cache() {
    let mut bundler = Bundler::new(BundlerOptions::default()).unwrap();
    let factory = Arc::new(RenderedFactory { code: "x".to_string(), map: None });
    bundler.hmr_render_cache.insert("a.js".into(), 1, 0, factory);
    bundler.begin_hmr_full_reload();
    assert!(bundler.hmr_render_cache.get("a.js", 1, 0).is_none());
  }
}
