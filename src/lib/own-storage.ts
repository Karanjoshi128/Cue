// Connecting a workspace's own R2 or S3 bucket ("Own storage").
//
// Off for everyone since 4 Dec 2026: every upload goes to Cue's storage,
// Settings no longer offers it, the server actions refuse it, and platform
// admins can't switch it on for anyone. No workspace had connected one. The
// code and the StorageConfig table stay, so setting this to true brings the
// option back; it then follows each workspace's "Own storage" switch again.
export const OWN_STORAGE_ENABLED = false;
