import { zassetAllow } from '../../common/ipc';
import type { PdfView } from '../../pdf-view/view';
import { flash } from '../chrome';
import { errorText, pptxLimitLabel, t as $t, tf as $tf } from '../../common/i18n';
import { imageContext, pdfContext, proseContext, slidesContext, richDocxContext, type WorkbenchViewContract, type WorkbenchViewProviders } from '../view-capabilities';
import type { ImageView as ImageViewT } from '../../image-view/view';
import type { RichDocxView as RichDocxViewT } from '../../docx-rich/view';
import type { MountRequest } from '../view-router';

type MediaView = PdfView | RichDocxViewT | ImageViewT | import('../../pptx-view/view').PptxView | import('../../prose-view/view').ProseView;

async function mountActivityView<T, V extends MediaView>(
  req: MountRequest, load: () => Promise<T>,
  create: (module: T, host: HTMLElement) => { instance: V; providers: WorkbenchViewProviders },
  options: { kind: 'pdf' | 'rich-docx' | 'slides' | 'prose' | 'image'; authorize?: boolean; fallback?: (err: unknown) => string },
): Promise<void> {
  const { runtime: { ctx, viewKey }, tab, mode, seq, stale } = req;
  let entry: WorkbenchViewContract | undefined;
  let host: HTMLElement | undefined;
  try {
    if (options.authorize) {
      await zassetAllow(tab.path);
      if (stale()) return;
    }
    const mod = await load();
    if (stale()) return;
    const element = document.createElement('div');
    host = element;
    element.style.cssText = 'height:100%';
    ctx.chrome.viewarea.appendChild(element);
    const { instance, providers } = create(mod, element);
    entry = ctx.state.activity.open({
      kind: options.kind, tabKey: viewKey(tab, mode), instance, epoch: seq, providers,
      hooks: { release: () => { instance.destroy(); element.remove(); } },
    });
    await instance.mount();
    if (stale()) { ctx.state.activity.release(entry); return; }
    if (!ctx.state.activity.activate(entry)) return;
    ctx.state.currentView = instance;
    if (options.kind !== 'image') ctx.chrome.sidebarCtl?.refreshOutlineState();
  } catch (err) {
    if (entry) ctx.state.activity.release(entry);
    else host?.remove();
    if (stale()) return;
    if (options.fallback) {
      flash(options.fallback(err));
      ctx.state.store.setRoute(tab.path, 'text');
    } else flash($tf('err.openFail', errorText(err)));
  }
}

export function mountPdf(req: MountRequest): Promise<void> {
  const { runtime: { ctx }, tab } = req;
  return mountActivityView(req, ctx.loadPdf, ({ PdfView }, pdfHost) => {
    const pv = new PdfView(pdfHost, tab.path, path => ctx.state.store.setRoute(path, 'text'));
    // 加载等待期就登记所有权（切标签即中止并销毁，不等挂载完成）；挂载完成且代次仍有效才接管壳层。
    // PDF 保留自己的阅读导航与相对缩放（中段动作），不是字号偏好；分页右轨给选页小地图。
    pv.onRailChange = () => ctx.chrome.reconcileRail(); // 文档就绪 / 页数变化 → 右轨重新对账
    pv.onRailSync = () => ctx.chrome.syncRail(); // 当前页变化 → 右轨按帧同步
    return { instance: pv, providers: { context: () => pdfContext(), edit: { canEdit: false, reasonKey: 'action.readOnly' } } };
  }, { kind: 'pdf', authorize: true });
}

export function mountRich(req: MountRequest): Promise<void> {
  const { runtime: { ctx }, tab } = req;
  return mountActivityView(req, ctx.loadRichDocx, (mod, richHost) => {
    const rv = new mod.RichDocxView(
      richHost,
      tab.path,
      (path: string, reason: string) => {
        // 回退 = 路由切文本投影（重建挂载）+ 如实提示原因
        ctx.state.store.setRoute(path, 'text');
        flash($tf('docxRich.fallback', reason));
      },
      (msg: string) => flash(msg),
      // 文档内的 http(s) / mailto 外链交系统浏览器（与渲染面同一安全通道）；页内书签留在视图里定位
      (url: string) => ctx.docs.openExternalUrl(url),
    );
    rv.onRevisionsChanged = () => ctx.chrome.refreshViewCommands();
    rv.onRailChange = () => ctx.chrome.reconcileRail(); // 分页完成 → 选页小地图就绪
    rv.onRailSync = () => ctx.chrome.syncRail(); // 当前页变化 → 右轨按帧同步
    rv.setPaper(ctx.state.settings.docxPaper === 'white' ? 'white' : 'theme');
    return { instance: rv, providers: { paper: rv,
        context: () => richDocxContext(), edit: { canEdit: false, reasonKey: 'action.readOnly' },
        toggles: { revisions: () => rv.isRevisionsOpen() },
      } };
  }, { kind: 'rich-docx', authorize: true, fallback: err => $tf('docxRich.fallback', errorText(err)) });
}

export function mountSlides(req: MountRequest): Promise<void> {
  const { runtime: { ctx }, tab } = req;
  return mountActivityView(req, ctx.loadPptx, (mod, host) => {
    const deck = new mod.PptxView(host, tab.path, {
      flash,
      onFallback: (path, reason) => {
        ctx.state.store.setRoute(path, 'text');
        flash($tf('pptx.fallback', pptxLimitLabel(String(reason instanceof Error ? reason.message : reason))));
      },
    });
    // 实例一创建就登记所有权；挂载完成且代次仍有效才接管壳层。幻灯片保留翻页 / 相对缩放（中段动作），
    // 字号偏好经 setFontSize 应用到文字；只读、分页右轨给选页小地图、无列标尺。currentView 在 await mount() 之后才写入
    // 并另挂 viewCleanup：切走时两条路径各销毁一次，未就绪的实例还会提前点亮幻灯片动作。
    deck.onRailChange = () => ctx.chrome.reconcileRail(); // 幻灯片渲染完成 → 选页小地图就绪
    deck.onRailSync = () => ctx.chrome.syncRail(); // 当前页变化 → 右轨按帧同步
    return { instance: deck, providers: {
        context: () => slidesContext(),
        edit: { canEdit: false, reasonKey: 'action.readOnly' },
        zoom: { get: () => ctx.state.settings.fontSize ?? 12, set: n => deck.setFontSize(n) },
      } };
  }, { kind: 'slides', fallback: err => $tf('pptx.fallback', pptxLimitLabel(errorText(err))) });
}

export function mountProse(req: MountRequest): Promise<void> {
  const { runtime: { ctx }, tab } = req;
  return mountActivityView(req, ctx.loadProse, (mod, host) => {
    const reader = new mod.ProseView(host, tab.path, {
      flash,
      // 旧文档阅读面是右轨参与者——滚动、补窗与采样交付后请求右轨同步（宿主按帧合并）
      onRailSync: () => ctx.chrome.syncRail(),
      onFallback: (path, reason) => {
        ctx.state.store.setRoute(path, 'text');
        flash($tf('prose.fallback', String(reason instanceof Error ? reason.message : reason)));
      },
    });
    // 实例一创建就登记所有权，挂载完成且代次仍有效才接管壳层。阅读面是右轨参与者、非等宽文本
    //（没有列标尺目标）；只读段落，字号是阅读字号。不暂存：切走即由登记表释放一次。
    return { instance: reader, providers: {
        context: () => proseContext(),
        edit: { canEdit: false, reasonKey: 'action.readOnly' },
        zoom: { get: () => ctx.state.settings.fontSize ?? 12, set: n => reader.setFontSize(n) },
        rail: { participant: reader },
      } };
  }, { kind: 'prose', fallback: err => $tf('prose.fallback', errorText(err)) });
}

export function mountImage(req: MountRequest): Promise<void> {
  const { runtime: { ctx }, tab } = req;
  return mountActivityView(req, ctx.loadImage, ({ ImageView }, imgHost) => {
    const iv = new ImageView(imgHost, tab.path);
    iv.onContextMenu = (event: MouseEvent) => ctx.chrome.menu([[$t('img.copy'), () => { void iv.copyImage(); }]], event.clientX, event.clientY);
    // 实例一创建就登记所有权；挂载完成且代次仍有效才接管壳层。
    // 图片保留自己的图像动作（适配 / 原始 / 缩放 / 旋转），不是字号偏好；无右轨、无列标尺。
    return { instance: iv, providers: { context: () => imageContext(), edit: { canEdit: false, reasonKey: 'action.readOnly' } } };
  }, { kind: 'image' });
}
