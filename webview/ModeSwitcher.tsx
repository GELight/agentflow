import type { LayerSelection, ModeConfig } from "../src/shared/protocol";

interface Props {
  modes: ModeConfig[];
  activeMode: string | null;
  activeLayer: LayerSelection;
  onSelectMode: (modeId: string | null) => void;
  onSelectLayer: (layer: LayerSelection) => void;
}

const LEGEND: { status: string; label: string }[] = [
  { status: "idle", label: "idle" },
  { status: "running", label: "running" },
  { status: "done", label: "done" },
  { status: "error", label: "error" },
  { status: "waiting", label: "waiting" },
];

export function ModeSwitcher(props: Props): JSX.Element {
  const { modes, activeMode, activeLayer, onSelectMode, onSelectLayer } = props;

  return (
    <div className="af-toolbar">
      <label className="af-control">
        <span className="af-control-label">Mode</span>
        <select
          value={activeMode ?? ""}
          onChange={(e) => onSelectMode(e.target.value || null)}
        >
          <option value="">All modes</option>
          {modes.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
      </label>

      <label className="af-control">
        <span className="af-control-label">Layer</span>
        <select
          value={activeLayer}
          onChange={(e) => onSelectLayer(e.target.value as LayerSelection)}
        >
          <option value="all">All</option>
          <option value="copilot">Copilot</option>
          <option value="claude">Claude Code</option>
        </select>
      </label>

      <div className="af-legend">
        {LEGEND.map((l) => (
          <span key={l.status} className="af-legend-item">
            <i className={`af-dot af-dot-${l.status}`} />
            {l.label}
          </span>
        ))}
      </div>
    </div>
  );
}
