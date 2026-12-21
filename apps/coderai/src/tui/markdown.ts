import { Container, Markdown as BaseMarkdown, truncateToWidth, type MarkdownTheme, type TuiMouseEvent, type TuiMouseDispatchResult } from '@coderai/pi-tui';
import { sanitizeTerminalText } from './sanitize.js';

export class Markdown extends Container {
  private source: string;
  private dirty = true;
  constructor(text: string, private readonly x: number, private readonly y: number, private readonly palette: MarkdownTheme) {
    super();
    this.source = sanitizeTerminalText(text);
  }
  setText(text: string): void { this.source = sanitizeTerminalText(text); this.dirty = true; }
  override invalidate(): void { this.dirty = true; super.invalidate(); }
  override render(width: number): string[] {
    if (!this.source.trim() || width < 1) return [];
    if (this.dirty) {
      this.clear();
      this.dirty = false;
      this.addChild(new BaseMarkdown(this.source, this.x, 0, this.palette, undefined, { renderLatex: false }));
    }
    const lines = super.render(width).map(line => truncateToWidth(line, width, ''));
    return this.y ? [...Array<string>(this.y).fill(' '.repeat(width)), ...lines, ...Array<string>(this.y).fill(' '.repeat(width))] : lines;
  }
  override handleMouse(event: TuiMouseEvent): TuiMouseDispatchResult | undefined {
    return super.handleMouse({ ...event, y: event.y - this.y, height: event.height - 2 * this.y });
  }
}
