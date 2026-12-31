# Shared image preview loading

Shared screenshots are stream references to validated original files. The daemon reads the image header at share time and currently discards the dimensions. The stream reader uses the same authenticated image route across devices. Opening a shared preview checks that the original is still available and matches the shared version.

The shared gallery estimates every unseen image as square and learns its size only after a browser load event. The initial tile is plain loading text. Background image reads run through a serial, cancellable request queue. Unmounting drops the component's blob URL. The request queue deduplicates concurrent requests but retains no successful bytes after they finish.

Optional dimensions and a bounded in-memory cache can address both symptoms without changing the image route or the stored image bytes.
