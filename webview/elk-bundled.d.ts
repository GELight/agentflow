declare module "elkjs/lib/elk.bundled.js" {
  export interface ElkNode {
    id: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    children?: ElkNode[];
    edges?: unknown[];
    layoutOptions?: Record<string, string>;
  }

  export default class ELK {
    constructor(options?: unknown);
    layout(graph: unknown): Promise<ElkNode>;
  }
}
