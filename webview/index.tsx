import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/style.css";
import "./styles.css";
import type {
  LayerSelection,
  RuntimeState,
  ToWebviewMessage,
  Topology,
} from "../src/shared/protocol";
import { postMessage } from "./vscodeApi";
import { FlowCanvas } from "./FlowCanvas";
import { ModeSwitcher } from "./ModeSwitcher";

const EMPTY_TOPOLOGY: Topology = { nodes: [], edges: [], modes: [] };

function App(): JSX.Element {
  const [topology, setTopology] = useState<Topology>(EMPTY_TOPOLOGY);
  const [runtime, setRuntime] = useState<Record<string, RuntimeState>>({});
  const [activeMode, setActiveMode] = useState<string | null>(null);
  const [activeLayer, setActiveLayer] = useState<LayerSelection>("all");

  useEffect(() => {
    const handler = (event: MessageEvent<ToWebviewMessage>): void => {
      const msg = event.data;
      switch (msg.type) {
        case "topology":
          setTopology(msg.topology);
          break;
        case "runtime":
          setRuntime(msg.runtime);
          break;
        case "activeMode":
          setActiveMode(msg.modeId);
          break;
        case "activeLayer":
          setActiveLayer(msg.layer);
          break;
      }
    };
    window.addEventListener("message", handler);
    postMessage({ type: "ready" });
    return () => window.removeEventListener("message", handler);
  }, []);

  const onSelectMode = (modeId: string | null): void => {
    setActiveMode(modeId);
    postMessage({ type: "selectMode", modeId });
  };

  const onSelectLayer = (layer: LayerSelection): void => {
    setActiveLayer(layer);
    postMessage({ type: "selectLayer", layer });
  };

  const onOpenNode = (nodeId: string): void => {
    postMessage({ type: "openNode", nodeId });
  };

  const onOpenLog = (nodeId: string): void => {
    postMessage({ type: "openLog", nodeId });
  };

  return (
    <div className="af-app">
      <ModeSwitcher
        modes={topology.modes}
        activeMode={activeMode}
        activeLayer={activeLayer}
        onSelectMode={onSelectMode}
        onSelectLayer={onSelectLayer}
      />
      <FlowCanvas
        topology={topology}
        runtime={runtime}
        activeMode={activeMode}
        activeLayer={activeLayer}
        onOpenNode={onOpenNode}
        onOpenLog={onOpenLog}
      />
    </div>
  );
}

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(<App />);
}
