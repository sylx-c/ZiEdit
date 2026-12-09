// render-model —— 离线渲染服务（render-service.ts / pm/nodeviews/render.ts）共用的输入描述。
// 旧的 Lezer 节点提取与占位序列化（renderBlockAt / renderPlaceholder / escapeRenderText）随旧渲染管线退役：
// PM 的 math / mermaid NodeView 直接按节点构造这份描述。

export interface RenderBlock {
  kind: 'math' | 'mermaid';
  source: string;
  display: boolean;
  from: number;
  to: number;
}
