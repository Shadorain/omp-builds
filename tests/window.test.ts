import { afterEach, expect, test } from 'bun:test';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { closeSummary, openSummary, pickSummary } from '../src/summary';
import { closeWindow, openWindow, windowOpen } from '../src/window';

type RowsView = { render(width: number): readonly string[]; handleInput?(data: string): void };
type Factory = (ui: unknown, theme: unknown, bindings: unknown, done: (value: unknown) => void) => unknown;

function fixture() {
	let listener: ((data: string) => { consume?: boolean; data?: string } | undefined) | undefined;
	let widget: unknown;
	let view: RowsView | undefined;
	let customOpen = false;
	const size = { columns: 40, rows: 12 };
	const ui = {
		requestRender() {},
		size: () => size,
		suspend: async <T>(run: () => Promise<T>) => run(),
	};
	const theme = {
		fg: (_color: string, text: string) => text,
		palette: (_color: number, text: string) => text,
		style: (_style: string, text: string) => text,
	};
	const ctx = {
		ui: {
			onTerminalInput(handler: typeof listener) {
				listener = handler;
				return () => {
					listener = undefined;
				};
			},
			setWidget(_name: string, value: unknown) {
				widget = value;
			},
			custom<T>(factory: unknown): Promise<T> {
				const { promise, resolve } = Promise.withResolvers<T>();
				customOpen = true;
				const done = (result: unknown) => {
					customOpen = false;
					resolve(result as T);
				};
				view = (factory as Factory)(ui, theme, {}, done) as RowsView;
				return promise;
			},
		},
	} as unknown as ExtensionContext;
	return {
		ctx,
		input: (data: string) => {
			view?.handleInput?.(data);
			return listener?.(data);
		},
		render: () => view?.render(size.columns) ?? [],
		customOpen: () => customOpen,
		hasListener: () => listener !== undefined,
		hasWidget: () => widget !== undefined,
	};
}

const summary = { at: '2026-11-26T12:00:00Z', text: 'Build completed.' };
afterEach(() => {
	closeSummary();
	closeWindow();
});

for (const data of ['\x1b', '\x1b[27u', '\x1b[27;1u', '\x1b[27;1:1u', '\x1b[27;1:2u', '\x1b[27;65u', '\x1b[27;1;27~']) {
	test(`summary report closes on Escape ${JSON.stringify(data)}`, () => {
		const ui = fixture();
		openSummary(ui.ctx, summary);
		expect(ui.customOpen()).toBe(true);
		ui.input(data);
		expect(ui.customOpen()).toBe(false);
		expect(ui.hasWidget()).toBe(false);
		expect(ui.hasListener()).toBe(false);
	});
}

for (const data of ['x', '\x1bx', '\x1b[A', '\x1b[27;2u', '\x1b[27;1:3u', '\x1b[200~\x1b[27u\x1b[201~']) {
	test(`summary report stays open for ${JSON.stringify(data)}`, () => {
		const ui = fixture();
		openSummary(ui.ctx, summary);
		ui.input(data);
		expect(ui.customOpen()).toBe(true);
	});
}

test('summary report scrolls the complete Markdown body', () => {
	const ui = fixture();
	openSummary(ui.ctx, {
		...summary,
		text: Array.from({ length: 40 }, (_, index) => `Report line ${index + 1}`).join('\n'),
	});
	const before = ui.render().join('\n');
	for (let i = 0; i < 10; i++) ui.input('\x1b[6~');
	const after = ui.render().join('\n');
	expect(before).toContain('Report line 1');
	expect(after).toContain('Report line 40');
	expect(after).not.toContain('Report line 1');
});

test('summary picker previews entries and resolves the chosen summary', async () => {
	const ui = fixture();
	const older = { at: '2026-11-25T12:00:00Z', text: 'Older summary preview.' };
	const latest = { at: '2026-11-26T12:00:00Z', text: 'Latest summary preview.' };
	const picked = pickSummary(ui.ctx, [older, latest]);
	expect(ui.render().join('\n')).toContain('Latest summary preview.');
	ui.input('\x1b[B');
	expect(ui.render().join('\n')).toContain('Older summary preview.');
	ui.input('\r');
	expect(await picked).toEqual(older);
	expect(ui.customOpen()).toBe(false);
});

for (const kind of ['status', 'config'] as const) {
	test(`Escape closes the ${kind} widget`, () => {
		const ui = fixture();
		openWindow(ui.ctx, kind, kind, () => []);
		expect(windowOpen(kind)).toBe(true);
		expect(ui.hasWidget()).toBe(true);
		expect(ui.input('\x1b')).toEqual({ consume: true });
		expect(windowOpen(kind)).toBe(false);
		expect(ui.hasWidget()).toBe(false);
		expect(ui.hasListener()).toBe(false);
	});
}

test('Escape invokes a generic window callback once', () => {
	const ui = fixture();
	let restored = 0;
	openWindow(
		ui.ctx,
		'status',
		'Builds',
		() => [],
		() => restored++,
	);
	ui.input('\x1b');
	expect(restored).toBe(1);
	expect(windowOpen('status')).toBe(false);
	expect(ui.hasWidget()).toBe(false);
});
