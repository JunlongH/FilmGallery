import {
  LEAFLET_JS,
  LEAFLET_CSS,
  MARKERCLUSTER_JS,
  MARKERCLUSTER_CSS,
  MARKERCLUSTER_DEFAULT_CSS,
} from './leafletVendor';
import { getTileLayerConfig } from '@filmgallery/shared/mapUtils';

/**
 * Serialize a shared tile-layer config into a Leaflet `L.tileLayer` options
 * object-literal string, merged with mobile perf defaults.
 *
 * Performance options (all real Leaflet GridLayer options):
 *  - fadeAnimation: false   — avoids an Android WebView repaint glitch and
 *    removes the per-tile fade that looks like lag on emulators.
 *  - updateWhenZooming: false / updateWhenIdle: true — only fetch tiles once
 *    zoom/pan settles (saves bandwidth on mobile networks).
 *  - keepBuffer: 2 — retain 2 layers of offscreen tiles for smoother panning.
 *
 * NOTE: Leaflet TileLayer has NO `cache` option; HTTP caching is handled by
 * the WebView. Do not add `cache: true` (no-op, misleading).
 */
function buildTileOptionsString(config: { maxZoom?: number; subdomains?: string[]; className?: string; attribution?: string }): string {
  const parts: string[] = [];
  parts.push(`maxZoom: ${config.maxZoom ?? 19}`);
  if (config.attribution) parts.push(`attribution: ${JSON.stringify(config.attribution)}`);
  if (config.subdomains) parts.push(`subdomains: ${JSON.stringify(config.subdomains)}`);
  if (config.className) parts.push(`className: ${JSON.stringify(config.className)}`);
  parts.push('fadeAnimation: false');
  parts.push('updateWhenZooming: false');
  parts.push('updateWhenIdle: true');
  parts.push('keepBuffer: 2');
  return `{ ${parts.join(', ')} }`;
}

// Inline-SVG divIcon for the pick marker. Leaflet's default marker loads
// marker-icon.png from a relative path that is unresolvable inside an inline
// HTML WebView (no base URL) → the icon silently fails to render. A divIcon
// with inline SVG has no external assets and always renders. Mirrors the
// desktop LocationPicker.jsx `pinIcon`.
const PICK_MARKER_ICON_DEF = `L.divIcon({
  className: 'fg-pick-marker',
  html: '<svg width="32" height="32" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 010-5 2.5 2.5 0 010 5z" fill="#ef4444" stroke="white" stroke-width="1.5"/></svg>',
  iconSize: [32, 32],
  iconAnchor: [16, 32]
})`;

export const getLeafletHtml = (
  initialRegion: any,
  mapProvider: 'osm' | 'amap' = 'osm',
  isDark = false,
  mode: 'view' | 'pick' = 'view',
  initialLatLng: [number, number] | null = null
) => {
  // The mobile app offers a key-free OSM basemap in both display modes.
  const tileConfig = mapProvider === 'osm' ? {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    maxZoom: 19,
    className: isDark ? 'osm-dark-tile' : undefined,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  } : getTileLayerConfig(mapProvider, isDark ? 'dark' : 'light');
  const tileUrl = JSON.stringify(tileConfig.url);
  const tileOptions = buildTileOptionsString(tileConfig);

  const isPickMode = mode === 'pick';
  // Always declare pickMarker with `let`. Even when there is an initial
  // coordinate, the click handler's else-branch reassigns it; declaring
  // `const` when initial is set would throw TypeError on that assignment
  // if behavior ever changed.
  const pickMarkerInit = initialLatLng
    ? `let pickMarker = L.marker([${initialLatLng[0]}, ${initialLatLng[1]}], { draggable: true, icon: ${PICK_MARKER_ICON_DEF} }).addTo(map);`
    : `let pickMarker = null;`;

  // In pick mode, map clicks move the marker and post a MAP_PICK message,
  // and incoming CENTER_MAP messages (from the GPS button) pan the map and
  // marker. In view mode, the original photo-cluster behavior is preserved.
  const pickModeScript = `
        ${pickMarkerInit}

        function handleMessage(event) {
            try {
                const data = JSON.parse(event.data);
                if (data.type === 'CENTER_MAP') {
                    const { lat, lng, zoom } = data.payload;
                    map.setView([lat, lng], zoom || 15, { animate: true });
                    if (pickMarker) {
                        pickMarker.setLatLng([lat, lng]);
                    } else {
                        pickMarker = L.marker([lat, lng], { draggable: true, icon: ${PICK_MARKER_ICON_DEF} }).addTo(map);
                    }
                }
            } catch (e) {
                console.error('pick handleMessage error', e);
            }
        }
        document.addEventListener('message', handleMessage);
        window.addEventListener('message', handleMessage);

        map.on('click', function(e) {
            const lat = e.latlng.lat;
            const lng = e.latlng.lng;
            if (pickMarker) {
                pickMarker.setLatLng([lat, lng]);
            } else {
                pickMarker = L.marker([lat, lng], { draggable: true, icon: ${PICK_MARKER_ICON_DEF} }).addTo(map);
            }
            sendMessage('MAP_PICK', { lat, lng });
        });

        if (pickMarker) {
            pickMarker.on('dragend', function(e) {
                const ll = e.target.getLatLng();
                sendMessage('MAP_PICK', { lat: ll.lat, lng: ll.lng });
            });
        }

        sendMessage('MAP_READY', null);
    `;

  const viewModeScript = `
        const pending = new Set();
        const covers = new Map();
        let cacheLength = 0, frame = 0;
        function scheduleCovers() {
            if (!frame) frame = requestAnimationFrame(loadVisibleCovers);
        }
        function loadVisibleCovers() {
            frame = 0;
            const viewport = map.getContainer().getBoundingClientRect();
            for (const img of document.querySelectorAll('.fg-marker-image:not([src])')) {
                const rect = img.getBoundingClientRect();
                if (rect.right <= viewport.left || rect.left >= viewport.right || rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
                const id = Number(img.dataset.ids.split(',')[0]);
                if (covers.has(id)) img.src = covers.get(id);
                else if (pending.size < 4 && !pending.has(id)) {
                    pending.add(id);
                    sendMessage('GET_THUMBNAIL', { id: id });
                }
            }
        }
        function skipCover(img) {
            const remaining = img.dataset.ids.split(',').slice(1);
            if (remaining.length) {
                img.dataset.ids = remaining.join(',');
                img.removeAttribute('src');
            } else img.remove();
            scheduleCovers();
        }
        function applyThumbnail(id, image) {
            if (!pending.delete(id)) return;
            if (image) {
                covers.set(id, image);
                cacheLength += image.length;
            }
            for (const img of document.querySelectorAll('.fg-marker-image:not([src])')) {
                if (Number(img.dataset.ids.split(',')[0]) !== id) continue;
                if (image) img.src = image;
                else skipCover(img);
            }
            while (cacheLength > 3 * 1024 * 1024) {
                const oldest = covers.keys().next().value;
                cacheLength -= covers.get(oldest).length;
                covers.delete(oldest);
            }
            scheduleCovers();
        }
        const PhotoIcon = L.DivIcon.extend({
            createIcon: function(oldIcon) {
                const el = L.DivIcon.prototype.createIcon.call(this, oldIcon);
                const frame = el.querySelector('.fg-photo-frame');
                const ids = this.options.coverIds;
                if (ids.length) {
                    const img = document.createElement('img');
                    img.alt = '';
                    img.className = 'fg-marker-image';
                    img.dataset.ids = ids.join(',');
                    img.onload = function() {
                        const ratio = Math.min(2, Math.max(0.6, img.naturalWidth / img.naturalHeight || 1));
                        const width = Math.min(58, 50 * ratio, Math.sqrt(2050 * ratio));
                        frame.style.width = Math.round(width) + 'px';
                        frame.style.height = Math.round(width / ratio) + 'px';
                        frame.classList.add('fg-has-cover');
                    };
                    img.onerror = function() { skipCover(img); };
                    frame.appendChild(img);
                    scheduleCovers();
                }
                return el;
            }
        });
        function photoIcon(ids, count) {
            return new PhotoIcon({
                coverIds: ids, className: count > 1 ? 'fg-photo-pin' : 'fg-photo-pin fg-single-pin',
                html: '<span class="fg-photo-frame">' + (count > 1 ? '<span class="fg-marker-count">' + count + '</span>' : '') + '</span>',
                iconSize: [64, 56], iconAnchor: [32, 56]
            });
        }
        map.on('moveend zoomend', scheduleCovers);
        // Marker Cluster Group
        let markers = L.markerClusterGroup({
            showCoverageOnHover: false,
            zoomToBoundsOnClick: true,
            maxClusterRadius: 60,
            spiderfyOnMaxZoom: true,
            spiderfyDistanceMultiplier: 2,

            iconCreateFunction: function (cluster) {
                const ids = [];
                for (const marker of cluster.getAllChildMarkers()) {
                    if (marker.options.coverId != null) ids.push(marker.options.coverId);
                    if (ids.length === 3) break;
                }
                return photoIcon(ids, cluster.getChildCount());
            }
        });

        map.addLayer(markers);

        document.addEventListener('message', handleMessage);
        window.addEventListener('message', handleMessage);

        function handleMessage(event) {
            try {
                const data = JSON.parse(event.data);
                if (data.type === 'UPDATE_PHOTOS') {
                    updateMarkers(data.payload);
                } else if (data.type === 'THUMBNAIL') {
                    applyThumbnail(data.payload.id, data.payload.image);
                } else if (data.type === 'FIT_BOUNDS') {
                    fitPhotoBounds(data.payload);
                } else if (data.type === 'CENTER_MAP') {
                    const { lat, lng, zoom } = data.payload;
                    map.setView([lat, lng], zoom || 15, { animate: true });
                }
            } catch (e) {
                console.error('Error parsing message', e);
            }
        }

        function updateMarkers(photos) {
            pending.clear();
            covers.clear();
            cacheLength = 0;
            markers.clearLayers();

            const newMarkers = photos.map((photo) => {
                const lat = parseFloat(photo.latitude);
                const lng = parseFloat(photo.longitude);
                if (isNaN(lat) || isNaN(lng)) return null;

                const coverId = photo.hasThumbnail ? photo.id : null;
                const marker = L.marker([lat, lng], { coverId: coverId, icon: photoIcon(coverId == null ? [] : [coverId], 1) });

                marker.on('click', () => {
                   sendMessage('MARKER_PRESS', photo);
                });

                return marker;
            }).filter((m) => m !== null);

            markers.addLayers(newMarkers);
        }

        sendMessage('MAP_READY', null);
    `;

  return `
<!DOCTYPE html>
<html>
<head>
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
    <style>${LEAFLET_CSS}</style>
    <style>${MARKERCLUSTER_CSS}</style>
    <style>${MARKERCLUSTER_DEFAULT_CSS}</style>
    <style>
        body { margin: 0; padding: 0; }
        #map { width: 100vw; height: 100vh; background-color: ${isDark ? '#1a1a1a' : '#f8f9fa'}; }
        .osm-dark-tile, .amap-dark-tile {
            filter: invert(1) hue-rotate(200deg) brightness(0.85) saturate(0.7);
        }
        .fg-pick-marker { background: transparent; border: none; }

        .fg-photo-pin { background: transparent; border: 0; }
        .fg-photo-frame {
            box-sizing: border-box;
            position: absolute;
            left: 50%;
            bottom: 5px;
            transform: translateX(-50%);
            width: 40px;
            height: 32px;
            display: grid;
            place-items: center;
            --frame-edge: ${isDark ? '#D3C8B8' : '#FFFCF7'};
            border: 2px solid var(--frame-edge);
            border-radius: 4px;
            background: ${isDark ? '#443C32' : '#E8DFD1'};
            color: ${isDark ? '#F5EADC' : '#564531'};
            font: 600 14px system-ui, sans-serif;
            box-shadow: 0 0 0 1px rgba(37,29,20,.25), 0 2px 5px rgba(0,0,0,.32);
        }
        .fg-photo-frame::after {
            content: ''; position: absolute; top: calc(100% + 2px); left: calc(50% - 5px);
            border: 5px solid transparent; border-bottom: 0; border-top-color: var(--frame-edge);
        }
        .fg-single-pin .fg-photo-frame:not(.fg-has-cover)::before {
            content: ''; width: 15px; height: 12px; border-radius: 2px; border: 1.5px solid currentColor;
            background: linear-gradient(140deg, transparent 54%, currentColor 55%, currentColor 64%, transparent 65%);
        }
        .leaflet-marker-pane .fg-photo-frame img.fg-marker-image {
            position: absolute; inset: 0; width: 100%; height: 100%; border-radius: 2px;
            object-fit: contain; opacity: 0; pointer-events: none;
        }
        .leaflet-marker-pane .fg-has-cover img.fg-marker-image { opacity: 1; }
        .fg-marker-count { z-index: 1; }
        .fg-has-cover { background: #292724; }
        .fg-has-cover .fg-marker-count { position: absolute; right: -5px; top: -5px; padding: 0 4px; border-radius: 4px;
            background: #302B26; color: #fff; border: 1px solid var(--frame-edge); font: 600 11px/15px system-ui, sans-serif; }
    </style>
</head>
<body>
    <div id="map"></div>

    <script>${LEAFLET_JS}</script>
    ${isPickMode ? '' : `<script>${MARKERCLUSTER_JS}</script>`}

    <script>
        const startLat = ${initialRegion.latitude ?? 31.2304};
        const startLng = ${initialRegion.longitude ?? 121.4737};
        const startZoom = ${isPickMode ? (initialLatLng ? '13' : '11') : '5'};

        const map = L.map('map', {
            zoomControl: false,
            attributionControl: false,
            maxZoom: 19
        });

        function fitPhotoBounds(corners) {
            const bounds = L.latLngBounds(corners);
            if (bounds.getNorthEast().equals(bounds.getSouthWest())) {
                map.setView(bounds.getCenter(), 14, { animate: false });
            } else {
                map.fitBounds(bounds, { paddingTopLeft: [40, 64], paddingBottomRight: [40, 46], maxZoom: 16, animate: false });
            }
        }
        const initialBounds = ${JSON.stringify(isPickMode ? null : initialRegion.bounds ?? null)};
        if (initialBounds) fitPhotoBounds(initialBounds);
        else map.setView(${JSON.stringify(isPickMode && initialLatLng ? initialLatLng : null)} || [startLat, startLng], startZoom);

        L.control.attribution({ position: 'topleft', prefix: false }).addTo(map);
        const tiles = L.tileLayer(${tileUrl}, ${tileOptions});
        const tileStates = new Map();
        let tileTimer, lastFailure = false;
        function reportTiles(timedOut) {
            const zoom = map.getZoom();
            const viewport = map.getContainer().getBoundingClientRect();
            let failed = false;
            tileStates.forEach(function(state, tile) {
                if (state.zoom !== zoom || !tile.isConnected) return;
                const rect = tile.getBoundingClientRect();
                if (rect.right <= viewport.left || rect.left >= viewport.right || rect.bottom <= viewport.top || rect.top >= viewport.bottom) return;
                if (state.status === 'error' || (timedOut && state.status === 'pending')) failed = true;
            });
            if (lastFailure !== failed) {
                lastFailure = failed;
                sendMessage('TILES_UNAVAILABLE', failed);
            }
        }
        tiles.on('loading', function() {
            clearTimeout(tileTimer);
            tileTimer = setTimeout(function() { reportTiles(true); }, 8000);
        });
        tiles.on('tileloadstart', function(e) { tileStates.set(e.tile, { zoom: e.coords.z, status: 'pending' }); });
        tiles.on('tileload tileerror', function(e) {
            tileStates.set(e.tile, { zoom: e.coords.z, status: e.type === 'tileerror' ? 'error' : 'loaded' });
        });
        tiles.on('tileunload', function(e) { tileStates.delete(e.tile); });
        tiles.on('load', function() {
            clearTimeout(tileTimer);
            reportTiles(false);
        });
        map.on('moveend', function() { reportTiles(false); });
        function retryTiles(event) {
            try {
                if (JSON.parse(event.data).type !== 'RETRY_TILES') return;
                lastFailure = false;
                tiles.redraw();
            } catch (_) {}
        }
        document.addEventListener('message', retryTiles);
        window.addEventListener('message', retryTiles);
        tiles.addTo(map);

        function sendMessage(type, payload) {
            if (window.ReactNativeWebView) {
                window.ReactNativeWebView.postMessage(JSON.stringify({ type, payload }));
            }
        }

        ${isPickMode ? pickModeScript : viewModeScript}

    </script>
</body>
</html>
`;
};
