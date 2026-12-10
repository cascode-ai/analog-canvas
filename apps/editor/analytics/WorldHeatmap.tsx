import { memo } from "react";
import type { Summary } from "./AnalyticsPage";
import land from "./land-110m.json";
import {
  landPathsForWorld,
  WORLD_BOUNDS,
  type FeatureCollection,
} from "./worldMap";
const MAP_W = 3600;
const MAP_H = Math.round(
  MAP_W *
    ((WORLD_BOUNDS.north - WORLD_BOUNDS.south) /
      (WORLD_BOUNDS.east - WORLD_BOUNDS.west)),
);
const LAND_PATHS = landPathsForWorld(
  land as unknown as FeatureCollection,
  MAP_W,
  MAP_H,
);
const fmt = new Intl.NumberFormat("en");
export default memo(function WorldHeatmap({
  points,
}: {
  points: Summary["points"];
}) {
  const maxCount = Math.max(1, ...points.map((point) => point.count));
  return (
    <div className="analytics-map-frame">
      <svg
        className="analytics-map-svg"
        viewBox={`0 0 ${MAP_W} ${MAP_H}`}
        role="img"
        aria-label="World heatmap of request origins"
      >
        <defs>
          <radialGradient id="analytics-heat-gradient">
            <stop offset="0%" stopOpacity="0.85" />
            <stop offset="55%" stopOpacity="0.35" />
            <stop offset="100%" stopOpacity="0" />
          </radialGradient>
        </defs>
        <rect
          className="analytics-map-ocean"
          x="0"
          y="0"
          width={MAP_W}
          height={MAP_H}
        />
        <g className="analytics-map-land" aria-hidden="true">
          {LAND_PATHS.map((path, index) => (
            <path d={path} key={index} />
          ))}
        </g>
        <g className="analytics-map-heat">
          {points.map((point) => {
            const cx = (point.lng + 180) * 10;
            const cy = (84 - point.lat) * 10;
            const radius = 18 + 64 * Math.sqrt(point.count / maxCount);
            const title = `${fmt.format(point.count)} views near ${point.lat}, ${point.lng}`;
            return (
              <g key={`${point.lat},${point.lng}`}>
                <circle
                  className="analytics-heat-blob"
                  cx={cx}
                  cy={cy}
                  r={radius}
                >
                  <title>{title}</title>
                </circle>
                <circle
                  className="analytics-heat-core"
                  cx={cx}
                  cy={cy}
                  r={Math.max(2.8, radius * 0.09)}
                >
                  <title>{title}</title>
                </circle>
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
});
