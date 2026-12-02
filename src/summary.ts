import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { decodeKey } from '@oh-my-pi/pi-tui/driver/input/keys';
import { renderMarkdown } from '@oh-my-pi/pi-tui/text/markdown/index';
import { truncate } from '@oh-my-pi/pi-tui/text/width';
import type { Summary } from './types';
import type { Theme } from './status-line';

const KEY_CONTEXT = { kitty: true, backspaceIsCtrl: false };
let closeCurrent: (() => void) | null = null;

/** Text of the last assistant message in `messages` that has any, or null. */
export function finalReply(messages: readonly unknown[]): string | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as { role?: unknown; content?: unknown };
		if (m?.role !== 'assistant' || !Array.isArray(m.content)) continue;
		const text = m.content
			.filter((c): c is { type: 'text'; text: string } => c?.type === 'text' && typeof c.text === 'string')
			.map(c => c.text)
			.join('\n')
			.trim();
		if (text) return text;
	}
	return null;
}

const when = (at: string) =>
	new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const firstLine = (summary: Summary) =>
	summary.text
		.split('\n')
		.find(line => line.trim())
		?.trim() ?? '(empty summary)';
const key = (data: string) => decodeKey(data, KEY_CONTEXT);

/** Open the selected summary as a full-height, scrollable report. */
export function openSummary(ctx: ExtensionContext, summary: Summary): void {
	closeCurrent?.();
	let finish: ((value: null) => void) | null = null;
	const pending = ctx.ui.custom<null>(
		(ui, theme, _bindings, done) => {
			let offset = 0;
			finish = done;
			let markdown: string[] = [];
			let markdownWidth = 0;
			const rows = {
				render(width: number): readonly string[] {
					if (markdownWidth !== width) {
						markdown = renderMarkdown(summary.text, width, { theme: theme as Theme });
						markdownWidth = width;
					}
					const height = Math.max(1, ui.size().rows - 4);
					const bodyHeight = Math.max(1, height - 2);
					const maxOffset = Math.max(0, markdown.length - bodyHeight);
					offset = Math.min(offset, maxOffset);
					return [
						theme.fg('accent', `Work summary · ${when(summary.at)}`),
						...markdown.slice(offset, offset + bodyHeight),
						theme.fg(
							'muted',
							`${offset + 1}–${Math.min(markdown.length, offset + bodyHeight)} of ${markdown.length} lines · ↑/↓ or PgUp/PgDn scroll · Esc close`,
						),
					];
				},
				handleInput(data: string): void {
					const k = key(data);
					if (!k || k.kind === 'release') return;
					const page = Math.max(1, ui.size().rows - 8);
					if (k.id === 'escape') done(null);
					else if (k.id === 'up') offset = Math.max(0, offset - 1);
					else if (k.id === 'down') offset += 1;
					else if (k.id === 'pageUp') offset = Math.max(0, offset - page);
					else if (k.id === 'pageDown') offset += page;
					else if (k.id === 'home') offset = 0;
					else if (k.id === 'end') offset = markdown.length;
					else return;
					ui.requestRender();
				},
				dispose(): void {
					if (finish === done) finish = null;
				},
			};
			return rows;
		},
		{ overlay: true },
	);
	const close = () => {
		finish?.(null);
		if (closeCurrent === close) closeCurrent = null;
	};
	closeCurrent = close;
	void pending.then(
		() => {
			if (closeCurrent === close) closeCurrent = null;
			finish = null;
		},
		() => {
			if (closeCurrent === close) closeCurrent = null;
			finish = null;
		},
	);
}

/** Close a report before opening another view. */
export function closeSummary(): void {
	closeCurrent?.();
}

/** Show newest-first summaries with a live preview, then return the chosen item. */
export async function pickSummary(ctx: ExtensionContext, summaries: Summary[]): Promise<Summary | null> {
	const newest = [...summaries].reverse();
	if (!newest.length) return null;
	let finish: ((value: Summary | null) => void) | null = null;
	const pending = ctx.ui.custom<Summary | null>(
		(ui, theme, _bindings, done) => {
			let selected = 0;
			finish = done;
			const rows = {
				render(width: number): readonly string[] {
					const height = Math.max(8, ui.size().rows);
					const listHeight = Math.max(3, Math.min(8, Math.floor((height - 6) / 2)));
					const start = Math.max(0, Math.min(selected - listHeight + 1, newest.length - listHeight));
					const end = Math.min(newest.length, start + listHeight);
					const labels = newest.slice(start, end).map((item, i) => {
						const index = start + i;
						const label = `${index === selected ? '›' : ' '} ${index + 1}. ${when(item.at)}  ${firstLine(item)}`;
						const clipped = truncate(label, width);
						return index === selected ? theme.fg('accent', clipped) : clipped;
					});
					const previewHeight = Math.max(1, height - labels.length - 4);
					const preview = renderMarkdown(newest[selected].text, width, { theme: theme as Theme });
					return [
						theme.fg('accent', 'Work summaries'),
						...labels,
						theme.fg('muted', 'Preview'),
						...preview.slice(0, previewHeight),
						theme.fg('muted', '↑/↓ choose · Enter open report · Esc close'),
					];
				},
				handleInput(data: string): void {
					const k = key(data);
					if (!k || k.kind === 'release') return;
					if (k.id === 'escape') done(null);
					else if (k.id === 'enter') done(newest[selected]);
					else if (k.id === 'up') selected = (selected + newest.length - 1) % newest.length;
					else if (k.id === 'down') selected = (selected + 1) % newest.length;
					else if (k.id === 'pageUp') selected = Math.max(0, selected - 5);
					else if (k.id === 'pageDown') selected = Math.min(newest.length - 1, selected + 5);
					else return;
					ui.requestRender();
				},
				dispose(): void {
					if (finish === done) finish = null;
				},
			};
			return rows;
		},
		{ overlay: true },
	);
	const close = () => finish?.(null);
	closeCurrent = close;
	try {
		return await pending;
	} finally {
		if (closeCurrent === close) closeCurrent = null;
		finish = null;
	}
}
