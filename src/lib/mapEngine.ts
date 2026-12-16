/**
 * The vector map engine: large, and only maps need it, so it is loaded on
 * demand — once. The driver app asks for it as soon as it opens (App.tsx), so
 * the map does not wait for the screen to be drawn first.
 */
const load = async () => {
  const [ml, , , worker] = await Promise.all([
    import('maplibre-gl'),
    import('@maplibre/maplibre-gl-leaflet'),
    import('maplibre-gl/dist/maplibre-gl.css'),
    // MapLibre 6 runs its worker from a separate file that the bundle does
    // not inline; point the engine at the copy Vite emits next to it.
    import('maplibre-gl/dist/maplibre-gl-worker.mjs?url'),
  ]);
  ml.setWorkerUrl(worker.default);
  // The worker outlives a map: coming back to the map's tab does not start a new one.
  ml.prewarm();
  return ml;
};

let engine: ReturnType<typeof load> | null = null;

export function loadMapEngine() {
  engine ??= load().catch(err => {
    // Offline or a bad moment: the next map tries again.
    engine = null;
    throw err;
  });
  return engine;
}
