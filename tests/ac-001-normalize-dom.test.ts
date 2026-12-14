// @vitest-environment jsdom
// 启动期陈旧 DOM 自愈回归锁（89bf712 记档风险收口）：normalizeEditorDom 在任意混合态下
// 都不得假设参照节点已就位——view/rail/main 不在预期父节点下时旧实现 insertBefore 会抛
// NotFoundError 使 boot 中断；本文件锁「任意退化形态 → 无抛错 → 归位权威结构」。
import { describe, expect, it } from 'vitest';
import { normalizeEditorDom } from '../src/shell/app';

/** 权威结构（与 index.html 一致）：editor-col > [conflictSlot, editor-body > [viewarea, editorRail]]。
 *  冲突条宿主占列首（有冲突条时视口整体下移）；退化夹具一律不带它——模拟 webview 缓存了旧 index.html。
 *  夹具里的 .ruler 是旧骨架的列标尺（已下线）：自愈时一并摘除。 */
function authorityHtml(): string {
  return `
    <div class="editor-row" id="editorRow">
      <div class="editor-col" id="editorCol">
        <div class="conflict-slot" id="conflictSlot"></div>
        <div class="editor-body" id="editorBody">
          <div class="view" id="viewarea"></div>
          <div class="editor-rail" id="editorRail"></div>
        </div>
      </div>
    </div>`;
}

function expectAuthority(): void {
  const col = document.getElementById('editorCol')!;
  const slot = document.getElementById('conflictSlot')!;
  const body = document.getElementById('editorBody')!;
  const rail = document.getElementById('editorRail')!;
  const view = document.getElementById('viewarea')!;
  expect(document.getElementById('editorMain')).toBeNull();
  expect(slot).toBeTruthy(); // 宿主缺席时补建，boot 随后 el('conflictSlot') 才不会抛
  expect(col.children).toHaveLength(2);
  expect(col.children[0]).toBe(slot);
  expect(slot).toMatchObject({ className: 'conflict-slot' });
  expect(col.querySelector('.ruler')).toBeNull();
  expect(col.children[1]).toBe(body);
  expect(body.children[0]).toBe(view);
  expect(body.children[1]).toBe(rail);
}

describe('normalizeEditorDom 陈旧 DOM 自愈', () => {
  it('健康结构保持不变（冲突条宿主占列首，正文紧随其后）', () => {
    document.body.innerHTML = authorityHtml();
    const before = document.getElementById('editorCol')!.innerHTML;
    normalizeEditorDom();
    expect(document.getElementById('editorCol')!.innerHTML).toBe(before);
    expectAuthority();
  });

  it('宿主不在列首（旧骨架里排在标尺之后）时挪回列首，残留的旧标尺节点摘除', () => {
    document.body.innerHTML = `
      <div id="editorCol">
        <div class="ruler"></div>
        <div class="conflict-slot" id="conflictSlot"></div>
        <div id="editorBody"><div id="viewarea"></div><div id="editorRail"></div></div>
      </div>`;
    const slot = document.getElementById('conflictSlot');
    const ruler = document.querySelector('.ruler');
    normalizeEditorDom();
    expectAuthority();
    expect(document.getElementById('conflictSlot')).toBe(slot); // 原节点复用，不另建
    expect(document.querySelectorAll('#conflictSlot')).toHaveLength(1);
    expect(ruler!.isConnected).toBe(false);
  });

  it('旧包裹层 editorMain（内含旧标尺与 body）拆包归位，补建的宿主居于列首', () => {
    document.body.innerHTML = `
      <div id="editorCol">
        <div id="editorMain">
          <div class="ruler"></div>
          <div id="editorBody"><div id="viewarea"></div><div id="editorRail"></div></div>
        </div>
      </div>`;
    normalizeEditorDom();
    expectAuthority();
  });

  it('view/rail 均不在 body 下（记档 NotFoundError 场景）不抛错并归位', () => {
    document.body.innerHTML = `
      <div id="editorCol">
        <div class="ruler"></div>
        <div id="editorBody"></div>
        <div id="viewarea"></div>
        <div id="editorRail"></div>
      </div>`;
    expect(() => normalizeEditorDom()).not.toThrow();
    expectAuthority();
  });

  it('游离的 editorMain 含 body 时先救出 body 再移除包裹层', () => {
    document.body.innerHTML = `
      <div id="editorCol">
        <div class="ruler"></div>
        <div id="editorRail"></div>
      </div>`;
    const main = document.createElement('div');
    main.id = 'editorMain';
    const body = document.createElement('div');
    body.id = 'editorBody';
    const view = document.createElement('div');
    view.id = 'viewarea';
    body.appendChild(view);
    main.appendChild(body);
    document.body.appendChild(main); // main 不在 col 下
    expect(() => normalizeEditorDom()).not.toThrow();
    expectAuthority();
  });

  it('editorMain 在 col 下但不含 body（只剩旧标尺）：包裹层移除', () => {
    document.body.innerHTML = `
      <div id="editorCol">
        <div id="editorMain"><div class="ruler"></div></div>
        <div id="editorBody"><div id="viewarea"></div><div id="editorRail"></div></div>
      </div>`;
    normalizeEditorDom();
    expectAuthority();
  });

  it('旧骨架遗留的标尺与包裹层都已摘除：归位后列首到正文之间没有多余节点', () => {
    document.body.innerHTML = `
      <div class="editor-row" id="editorRow">
        <div class="editor-col" id="editorCol">
          <div class="ruler"></div>
          <div id="editorMain"><div class="ruler"></div><div id="editorBody"><div id="viewarea"></div></div></div>
          <div id="editorRail"></div>
        </div>
      </div>`;
    expect(() => normalizeEditorDom()).not.toThrow();
    expectAuthority();
  });
});
