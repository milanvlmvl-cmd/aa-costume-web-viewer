/**
 * Default asset base URL for raw ArcheAge 3.5 costume files (refs/aac35/).
 *
 * Set this to your Cloudflare R2 public bucket URL (e.g. "https://pub-xxxx.r2.dev")
 * or a custom domain (e.g. "https://assets.yourdomain.com") that serves:
 *   game/objects/characters/<race>/<gender>/costume/<variant>_<code>/<variant>_<code>.chr
 *   game/objects/characters/<race>/<gender>/costume/<variant>_<code>/<variant>_<code>.mtl
 *   game/objects/characters/<race>/<gender>/costume/<variant>_<code>/<variant>_<code>_df.dds
 *
 * Leave empty ("") to load from the same origin (great for local testing) or drag-and-drop local files.
 * Users can also override this via ?assets=https://... or the "Asset URL" button in the toolbar.
 */
export const DEFAULT_ASSET_BASE_URL = "https://pub-831eafc411f241b4a723d70b9d0565c4.r2.dev";
