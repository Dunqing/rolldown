use arcstr::ArcStr;

#[derive(Debug)]
pub struct HmrLazyChunkOutput {
  pub code: String,
  pub filename: String,
  /// The chunk's sourcemap, when `sourcemap` is `File` or `Hidden`. The consumer
  /// serves it under `sourcemap_filename`, which is what the chunk's
  /// `sourceMappingURL` refers to.
  pub sourcemap: Option<String>,
  pub sourcemap_filename: Option<String>,
  /// `(stable id, render-time stamp)` for every module this chunk carries — the
  /// pending-payload entry that the delivery-time ship-map write consumes
  /// (`DevEngine::notify_payload_delivered`).
  pub carried: Vec<(ArcStr, u32)>,
  /// Measurement only (`ROLLDOWN_DEV_LOCK_TIMING`): time spent scanning (incl. side-effect
  /// overrides) and rendering (walk, render, join) inside the compile.
  pub scan_time: std::time::Duration,
  pub render_time: std::time::Duration,
}
