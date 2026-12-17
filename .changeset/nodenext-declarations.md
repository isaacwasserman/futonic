---
"futonic": patch
---

Fix the type declarations under `moduleResolution: "node16"` and `"nodenext"`. Before, the `.d.ts` files used relative imports with no file extension, so these projects saw no exports from `futonic` (#41).

Remove the `futonic/s3` export. Its files were removed in 0.3.0, so the export resolved to nothing. Use `files-sdk/s3`.
