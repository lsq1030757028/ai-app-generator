import React, { useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import pptxgen from "pptxgenjs";
import "./styles.css";

type Slide = { id: string; heading: string; body: string; appended?: boolean };

const DEFAULT_TITLE = "2024 年度业务回顾";
const DEFAULT_OUTLINE = "年度成果 | 全年营收增长 18%。\n明年目标 | 拓展华南与西南市场。";

function parseOutline(text: string, startIndex: number): Slide[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line, i) => {
      const idx = line.indexOf("|");
      const heading = idx >= 0 ? line.slice(0, idx).trim() : line;
      const body = idx >= 0 ? line.slice(idx + 1).trim() : "";
      return {
        id: `slide-${startIndex + i}-${heading}`,
        heading,
        body,
      };
    });
}

/** Extract appended slide instructions like "追加一页：标题 | 正文。" */
function parseAppendRequests(text: string, startIndex: number): Slide[] {
  const result: Slide[] = [];
  const lines = text
    .split(/\r?\n/)
    .flatMap((l) => l.split(/(?=追加一页)/g))
    .map((l) => l.trim())
    .filter(Boolean);

  for (const raw of lines) {
    let line = raw;
    line = line.replace(/^追加(一页|幻灯片|页面)?\s*[:：]?\s*/, "");
    line = line.trim();
    if (!line) continue;

    let heading = "";
    let body = "";
    const idx = line.indexOf("|");
    if (idx >= 0) {
      heading = line.slice(0, idx).trim();
      body = line.slice(idx + 1).trim();
    } else {
      const m = line.match(/^(.*?)[:：]\s*(.+)$/);
      if (m) {
        heading = m[1].trim();
        body = m[2].trim();
      } else {
        heading = line;
      }
    }
    if (!heading) continue;
    result.push({
      id: `slide-${startIndex + result.length}-${heading}`,
      heading,
      body,
      appended: true,
    });
  }
  return result;
}

function App() {
  const [presentationTitle, setPresentationTitle] = useState(DEFAULT_TITLE);
  const [outline, setOutline] = useState(DEFAULT_OUTLINE);
  const [extraRequest, setExtraRequest] = useState("");
  const [slides, setSlides] = useState<Slide[]>([]);
  const [status, setStatus] = useState("填写大纲后点击「生成幻灯片」进行预览。");
  const [exporting, setExporting] = useState(false);
  const [activeSlide, setActiveSlide] = useState(0);
  const nextId = useRef(1000);

  const baseSlides = useMemo(() => parseOutline(outline, 0), [outline]);

  const handleGenerate = () => {
    const generated = parseOutline(outline, 0);
    const extra = parseAppendRequests(extraRequest, generated.length);
    setSlides([...generated, ...extra]);
    setActiveSlide(0);
    setStatus(
      generated.length === 0
        ? "大纲为空，未生成幻灯片。"
        : `已生成 ${generated.length + extra.length} 页幻灯片。`
    );
  };

  const handleRegenerate = () => {
    if (!extraRequest.trim()) {
      handleGenerate();
      return;
    }
    const appended = parseAppendRequests(extraRequest, nextId.current);
    nextId.current += appended.length + 1;
    const base = parseOutline(outline, 0);
    setSlides((prev) => {
      const kept = prev.length > 0 ? prev : base;
      // If the outline changed since the last generation, keep it in sync while
      // preserving already appended pages.
      const appendedExisting = kept.filter((s) => s.appended);
      const nextKept = prev.length > 0 ? [...base, ...appendedExisting] : kept;
      const merged = [...nextKept];
      for (const s of appended) {
        const exists = merged.some(
          (m) => m.heading === s.heading && m.body === s.body
        );
        if (!exists) merged.push(s);
      }
      setActiveSlide(merged.length - 1);
      setStatus(
        appended.length > 0
          ? `已在原有 ${nextKept.length} 页基础上追加 ${appended.length} 页，共 ${merged.length} 页。`
          : "未识别到新的追加页，预览保持不变。"
      );
      return merged;
    });
  };

  const handleExport = async () => {
    const deckSlides = slides.length > 0 ? slides : baseSlides;
    if (deckSlides.length === 0) {
      setStatus("没有可导出的幻灯片，请先生成预览。");
      return;
    }
    setExporting(true);
    setStatus("正在生成 PPTX…");
    try {
      const deck = new pptxgen();
      deck.layout = "LAYOUT_16x9";
      deck.author = "PPT 工具";
      deck.title = presentationTitle || "演示文稿";
      deckSlides.forEach((slide) => {
        const s = deck.addSlide();
        s.addText(slide.heading, {
          x: 0.6,
          y: 0.5,
          w: 8.8,
          h: 1.1,
          fontSize: 32,
          bold: true,
          color: "1F2937",
          breakLine: false,
        });
        if (slide.body) {
          const bodyLines = slide.body.split(/\r?\n/);
          s.addText(
            bodyLines.map((line) => ({
              text: line,
              options: { breakLine: true },
            })),
            {
              x: 0.6,
              y: 1.8,
              w: 8.8,
              h: 3.6,
              fontSize: 18,
              color: "374151",
              valign: "top",
            }
          );
        }
      });
      const file = await deck.write({ outputType: "arraybuffer" });
      (
        window as Window & {
          workbenchDownloadPptx: (name: string, bytes: ArrayBuffer) => void;
        }
      ).workbenchDownloadPptx("presentation.pptx", file as ArrayBuffer);
      setStatus(`已生成 ${deckSlides.length} 页幻灯片，等待工作台确认下载。`);
    } catch (err) {
      setStatus(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="app">
      <header className="app-header">
        <h1>轻量 PPT 工具</h1>
        <p>逐页填写标题与正文，实时预览并导出为 presentation.pptx。数据仅保存在本页内存中。</p>
      </header>

      <div className="layout">
        <aside className="panel editor">
          <h2>内容编辑</h2>

          <div className="field">
            <label className="field-label" htmlFor="presentation-title">
              演示标题
            </label>
            <input
              id="presentation-title"
              name="presentationTitle"
              type="text"
              value={presentationTitle}
              onChange={(e) => setPresentationTitle(e.target.value)}
              placeholder="例如：2024 年度业务回顾"
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="slide-outline">
              幻灯片大纲
            </label>
            <textarea
              id="slide-outline"
              name="slideOutline"
              rows={7}
              value={outline}
              onChange={(e) => setOutline(e.target.value)}
              placeholder={"每行一页，格式：标题 | 正文\n年度成果 | 全年营收增长 18%。"}
            />
          </div>
          <p className="hint">每行格式为「标题 | 正文」，一行对应一页幻灯片。</p>

          <div className="actions">
            <button type="button" className="btn primary" onClick={handleGenerate}>
              生成幻灯片
            </button>
          </div>

          <hr />

          <div className="field">
            <label className="field-label" htmlFor="extra-request">
              追加要求
            </label>
            <textarea
              id="extra-request"
              name="extraRequest"
              rows={3}
              value={extraRequest}
              onChange={(e) => setExtraRequest(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  handleRegenerate();
                }
              }}
              placeholder="例如：追加一页：下一步计划 | 下季度进入两个新城市。"
            />
          </div>
          <p className="hint">示例：追加一页：下一步计划 | 下季度进入两个新城市。</p>

          <div className="actions">
            <button type="button" className="btn" onClick={handleRegenerate}>
              重新生成
            </button>
            <button
              type="button"
              className="btn export"
              onClick={handleExport}
              disabled={exporting}
            >
              导出 PPTX
            </button>
          </div>

          <p className="status" role="status">
            {status}
          </p>
        </aside>

        <main className="panel preview-wrap">
          <div className="preview-head">
            <h2>幻灯片预览</h2>
            <span className="count">{slides.length} 页 · 无封面页</span>
          </div>

          <section
            className="preview"
            data-testid="appgen-pptx-preview"
            aria-label="幻灯片预览"
          >
            {slides.length === 0 ? (
              <p className="empty">尚未生成预览。填写左侧大纲后点击「生成幻灯片」。</p>
            ) : (
              slides.map((slide, i) => {
                const isAppended = Boolean(slide.appended);
                return (
                  <article
                    key={slide.id}
                    className={
                      "slide" + (i === activeSlide ? " slide-active" : "")
                    }
                    onClick={() => setActiveSlide(i)}
                  >
                    <div className="slide-meta">
                      第 {i + 1} 页
                      {isAppended ? " · 追加" : ""}
                      {presentationTitle ? ` · ${presentationTitle}` : ""}
                    </div>
                    <h3
                      className="slide-heading"
                      data-testid={
                        isAppended
                          ? "appgen-append-slide-heading"
                          : undefined
                      }
                    >
                      <span
                        data-testid={
                          isAppended ? undefined : "appgen-outline-slide-heading"
                        }
                      >
                        {slide.heading}
                      </span>
                    </h3>
                    <p
                      className="slide-body"
                      data-testid={
                        isAppended
                          ? "appgen-append-slide-body"
                          : undefined
                      }
                    >
                      <span
                        data-testid={
                          isAppended ? undefined : "appgen-outline-slide-body"
                        }
                      >
                        {slide.body}
                      </span>
                    </p>
                  </article>
                );
              })
            )}
          </section>
        </main>
      </div>
    </div>
  );
}

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(<App />);
}
