import { App, Component, MarkdownRenderer, Modal, Notice, Platform, setIcon } from 'obsidian';
import { RSVPEngine } from '../engine/rsvpEngine';
import { FontFamilyOption, ReaderState, ReadingBlock, SpeedReaderSettings, WordData } from '../types';
import { fitWordFont, pickSteadyFontSize, FIT_SAFETY, MIN_WORD_FONT_SIZE } from '../services/fontFitter';
import { loadOpenDyslexic } from '../services/openDyslexic';
import { formatRemainingTime, headingMenuLabel } from '../utils/labels';
import { isRTL } from '../utils/rtl';

/** A non-zero window max width below this (px) would render an unusable reader, so it is floored. */
const MIN_MODAL_MAX_WIDTH = 400;
/** Mirrors the `.speed-reader-word` gap in styles.css. */
const WORD_GAP_REM = 0.45;
/** Mirror styles.css font weights: the halves render at 500, the ORP glyph at 700. */
const HALF_WORD_WEIGHT = 500;
const ORP_WEIGHT = 700;

// How long after a touch its follow-up click may arrive and must be ignored.
const TOUCH_CLICK_WINDOW_MS = 700;
const BACK_WORDS = 10;

interface StatsParts {
	playPause: HTMLButtonElement;
	showsPause: boolean | null;
	wpm: HTMLElement;
	time: HTMLElement;
	headingBadge: HTMLElement | null;
}

export class SpeedReaderModal extends Modal {
	private readonly sourceText: string;
	private readonly sourcePath: string;
	private settings: SpeedReaderSettings;
	private readonly onSettingsChange: (settings: SpeedReaderSettings) => void;
	private readonly startOffset: number;
	private engine: RSVPEngine;
	private focusMode = false;
	private state: ReaderState | null = null;
	private wasPlayingBeforeBlur = false;
	private boundVisibilityHandler: () => void;
	private boundBlurHandler: () => void;
	private blockComponent: Component | null = null;
	private autoResumeCountdownId: number | null = null;

	private ownerDoc!: Document;
	private wordContainer!: HTMLElement;
	private statsEl!: HTMLElement;
	private progressBarContainer!: HTMLElement;
	private progressBarFill!: HTMLElement;
	private progressBarTooltip!: HTMLElement;
	private controlsEl!: HTMLElement;
	private contextEl!: HTMLElement;
	private sectionSelect!: HTMLSelectElement;
	private statsParts: StatsParts | null = null;
	private steadyFontSize: number | null = null;
	private lastTouch = -Infinity;
	private originalFont: FontFamilyOption = 'default';
	private measureCanvas: HTMLCanvasElement | null = null;
	private measureCtx: CanvasRenderingContext2D | null = null;
	private availableWidth = 0;
	private remPx = 16;
	private fontFamily = '';
	private resizeObserver: ResizeObserver | null = null;
	private resizeScheduled = false;
	private lastMeasuredWidth = -1;

	constructor(
		app: App,
		text: string,
		settings: SpeedReaderSettings,
		onSettingsChange: (settings: SpeedReaderSettings) => void,
		startOffset = 0,
		sourcePath = ''
	) {
		super(app);
		this.sourceText = text;
		this.sourcePath = sourcePath;
		this.settings = settings;
		this.onSettingsChange = onSettingsChange;
		this.startOffset = startOffset;
		this.boundVisibilityHandler = () => this.handleVisibilityChange();
		this.boundBlurHandler = () => this.handleWindowBlur();
		this.engine = new RSVPEngine(
			this.settings,
			(state) => {
				this.state = state;
				this.render();
			},
			() => {
				this.render();
			}
		);
	}

	open() {
		super.open();
		// Obsidian focuses the first control on open, which would outline the
		// section menu. Keep the focus on the reader itself.
		this.contentEl.focus({ preventScroll: true });
	}

	onOpen() {
		this.ownerDoc = this.containerEl.ownerDocument;
		const { contentEl, modalEl } = this;
		modalEl.addClass('speed-reader-modal');
		// On mobile, keep Obsidian's native (near full-screen) modal sizing.
		if (!Platform.isMobile) {
			// Obsidian's --modal-width custom property is not honored by every theme/version
			// (the modal then sizes to its content), so set width/max-width directly and with
			// priority so the configured size always wins.
			const modalWidth = `min(${this.settings.windowWidth}vw, calc(100vw - 4rem))`;
			const cappedMax = this.settings.windowMaxWidth > 0
				? Math.max(this.settings.windowMaxWidth, MIN_MODAL_MAX_WIDTH)
				: 0;
			modalEl.style.setProperty('width', modalWidth, 'important');
			modalEl.style.setProperty('max-width', cappedMax > 0 ? `${cappedMax}px` : 'none', 'important');
		}
		contentEl.empty();
		contentEl.addClass('speed-reader-content');
		contentEl.setAttr('tabindex', '-1');
		contentEl.focus();

		this.registerTouchGuards();

		this.wordContainer = contentEl.createDiv({ cls: 'speed-reader-word-container' });
		this.wordContainer.style.setProperty('--speed-reader-font-size', `${this.settings.fontSize}px`);
		this.wordContainer.style.setProperty('--speed-reader-letter-spacing', `${this.settings.letterSpacing / 100}em`);
		if (this.settings.orpColor) {
			this.wordContainer.style.setProperty('--speed-reader-orp-color', this.settings.orpColor);
		}
		this.applyFontFamily();
		this.onPress(this.wordContainer, (event) => {
			if ((event.target as HTMLElement).closest('.speed-reader-restart-btn, .speed-reader-close-btn, .speed-reader-resume-btn')) {
				return;
			}
			this.engine.togglePlayPause();
			this.refocusContent();
		}, () => !this.state?.activeBlock && !this.state?.finished);

		this.contextEl = contentEl.createDiv({ cls: 'speed-reader-context' });
		this.statsEl = contentEl.createDiv({ cls: 'speed-reader-stats' });

		this.progressBarContainer = contentEl.createDiv({ cls: 'speed-reader-progress-bar' });
		this.progressBarFill = this.progressBarContainer.createDiv({ cls: 'speed-reader-progress-fill' });
		this.progressBarTooltip = this.progressBarContainer.createDiv({ cls: 'speed-reader-progress-tooltip is-hidden' });
		this.progressBarContainer.addEventListener('click', (event) => this.onProgressClick(event));
		this.progressBarContainer.addEventListener('mousemove', (event) => this.onProgressHover(event));
		this.progressBarContainer.addEventListener('mouseleave', () => {
			this.progressBarTooltip.addClass('is-hidden');
		});

		this.controlsEl = contentEl.createDiv({ cls: 'speed-reader-controls' });

		this.refreshMetrics();
		this.resizeObserver = new ResizeObserver(() => this.onContainerResize());
		this.resizeObserver.observe(this.wordContainer);
		void this.ownerDoc.fonts?.ready.then(() => {
			if (this.contentEl.isConnected) {
				this.refreshMetrics();
				if (this.state) this.render();
			}
		});

		this.registerKeyboardHandlers();
		this.registerFocusHandlers();
		this.engine.loadText(this.sourceText, this.startOffset);
		this.buildHeadingSelector();
		void this.loadFonts();
	}

	onClose() {
		this.resizeObserver?.disconnect();
		this.resizeObserver = null;
		this.blockComponent?.unload();
		this.blockComponent = null;
		this.clearBlockCountdown();
		this.ownerDoc.removeEventListener('visibilitychange', this.boundVisibilityHandler);
		this.ownerDoc.defaultView?.removeEventListener('blur', this.boundBlurHandler);
		this.engine.pause();
		this.onSettingsChange(this.settings);
		this.contentEl.empty();
		this.measureCanvas?.remove();
		this.measureCanvas = null;
		this.measureCtx = null;
	}

	private applyFontFamily() {
		this.wordContainer.removeClass('font-monospace', 'font-sans-serif', 'font-opendyslexic');
		if (this.settings.fontFamily === 'monospace') {
			this.wordContainer.addClass('font-monospace');
		} else if (this.settings.fontFamily === 'sans-serif') {
			this.wordContainer.addClass('font-sans-serif');
		} else if (this.settings.fontFamily === 'opendyslexic') {
			this.wordContainer.addClass('font-opendyslexic');
		}
	}

	// Loaded on open, also for the font button. If it fails, the text font stays in use.
	private async loadFonts() {
		try {
			await loadOpenDyslexic(this.ownerDoc);
		} catch {
			return;
		}
		if (this.contentEl.isConnected && this.settings.fontFamily === 'opendyslexic') {
			this.refreshMetrics();
			if (this.state) this.render();
		}
	}

	private buildFontToggle(parent: HTMLElement) {
		const toggle = parent.createEl('button', { cls: 'speed-reader-font-toggle' });
		toggle.createSpan({ cls: 'speed-reader-font-original', text: 'A' });
		toggle.createSpan({ cls: 'speed-reader-font-dyslexic', text: 'A' });

		const update = () => {
			const isDyslexic = this.settings.fontFamily === 'opendyslexic';
			toggle.toggleClass('is-dyslexic', isDyslexic);
			toggle.setAttribute('aria-label', isDyslexic ? 'Switch to original font' : 'Switch to OpenDyslexic');
		};
		update();

		this.onPress(toggle, () => {
			if (this.settings.fontFamily !== 'opendyslexic') this.originalFont = this.settings.fontFamily;
			const fontFamily = this.settings.fontFamily === 'opendyslexic' ? this.originalFont : 'opendyslexic';
			this.settings = { ...this.settings, fontFamily };
			this.onSettingsChange(this.settings);
			this.applyFontFamily();
			this.refreshMetrics();
			this.render();
			update();
			this.refocusContent();
		});
	}

	private registerKeyboardHandlers() {
		this.scope.register([], ' ', (event) => {
			event.preventDefault();
			this.engine.togglePlayPause();
			return false;
		});

		this.scope.register([], 'Enter', (event) => {
			event.preventDefault();
			this.engine.togglePlayPause();
			return false;
		});

		this.scope.register([], 'ArrowLeft', (event) => {
			event.preventDefault();
			this.engine.rewind(10);
			return false;
		});

		this.scope.register([], 'ArrowRight', (event) => {
			event.preventDefault();
			this.engine.fastForward(10);
			return false;
		});

		this.scope.register([], 'ArrowUp', (event) => {
			event.preventDefault();
			this.adjustWpm(25);
			return false;
		});

		this.scope.register([], 'ArrowDown', (event) => {
			event.preventDefault();
			this.adjustWpm(-25);
			return false;
		});

		this.scope.register([], 'r', (event) => {
			event.preventDefault();
			this.engine.restart();
			return false;
		});

		this.scope.register([], '[', (event) => {
			event.preventDefault();
			this.engine.previousHeading();
			return false;
		});

		this.scope.register([], ']', (event) => {
			event.preventDefault();
			this.engine.nextHeading();
			return false;
		});

		this.scope.register([], 'Home', (event) => {
			event.preventDefault();
			this.engine.seekToIndex(0);
			return false;
		});

		this.scope.register([], '0', (event) => {
			event.preventDefault();
			this.engine.seekToIndex(0);
			return false;
		});

		this.scope.register([], 'f', (event) => {
			event.preventDefault();
			this.focusMode = !this.focusMode;
			this.contentEl.toggleClass('speed-reader-focus-active', this.focusMode);
			this.renderControls();
			return false;
		});

		this.scope.register([], 'Escape', (event) => {
			event.preventDefault();
			this.close();
			return false;
		});

		this.contentEl.addEventListener('keydown', (event) => {
			if (event.key === ' ') {
				event.preventDefault();
				this.engine.togglePlayPause();
			} else if (event.key === 'Enter') {
				event.preventDefault();
				this.engine.togglePlayPause();
			} else if (event.key === 'r' || event.key === 'R') {
				event.preventDefault();
				this.engine.restart();
			} else if (event.key === '[') {
				event.preventDefault();
				this.engine.previousHeading();
			} else if (event.key === ']') {
				event.preventDefault();
				this.engine.nextHeading();
			} else if (event.key === 'Home' || event.key === '0') {
				event.preventDefault();
				this.engine.seekToIndex(0);
			}
		});
	}

	private registerFocusHandlers() {
		this.ownerDoc.addEventListener('visibilitychange', this.boundVisibilityHandler);
		this.ownerDoc.defaultView?.addEventListener('blur', this.boundBlurHandler);
	}

	private handleVisibilityChange() {
		if (this.ownerDoc.hidden) {
			this.pauseIfPlaying();
		} else if (this.wasPlayingBeforeBlur) {
			this.wasPlayingBeforeBlur = false;
			this.engine.play();
		}
	}

	private handleWindowBlur() {
		if (!this.ownerDoc.hidden) {
			this.pauseIfPlaying();
		}
	}

	private pauseIfPlaying() {
		const state = this.state;
		if (state?.isPlaying) {
			this.wasPlayingBeforeBlur = true;
			this.engine.pause();
		}
	}

	private refocusContent() {
		const active = this.ownerDoc.activeElement;
		if (active instanceof HTMLButtonElement || active instanceof HTMLSelectElement) {
			this.contentEl.focus();
		}
	}

	private buildHeadingSelector() {
		const wrapper = this.statsEl.createDiv({ cls: 'speed-reader-section-select-wrapper', prepend: true });
		this.sectionSelect = wrapper.createEl('select', { cls: 'speed-reader-section-select' });
		this.sectionSelect.createEl('option', { text: 'Jump to section', value: '' });

		for (const heading of this.engine.getHeadings()) {
			this.sectionSelect.createEl('option', {
				text: headingMenuLabel(heading),
				value: String(heading.wordIndex)
			});
		}

		this.sectionSelect.addEventListener('change', () => {
			const value = this.sectionSelect.value;
			if (value.length === 0) return;

			const wordIndex = Number.parseInt(value, 10);
			if (!Number.isNaN(wordIndex)) {
				this.engine.jumpToHeading(wordIndex);
			}

			this.sectionSelect.value = '';
			this.refocusContent();
		});

		this.buildFontToggle(wrapper);
	}

	private adjustWpm(delta: number) {
		const newWpm = this.engine.adjustWpm(delta);
		this.settings = { ...this.settings, wpm: newWpm };
		this.engine.setSettings(this.settings);
		new Notice(`Speed: ${newWpm} WPM`);
	}

	private onProgressClick(event: MouseEvent) {
		const rect = this.progressBarContainer.getBoundingClientRect();
		if (rect.width <= 0) return;

		const percentage = (event.clientX - rect.left) / rect.width;
		this.engine.seekToPercent(percentage);
		this.refocusContent();
	}

	private onProgressHover(event: MouseEvent) {
		const state = this.state;
		if (!state || state.totalWords === 0) return;

		const rect = this.progressBarContainer.getBoundingClientRect();
		if (rect.width <= 0) return;

		const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
		const targetWord = Math.min(Math.floor(ratio * state.totalWords) + 1, state.totalWords);
		const percentage = Math.round(ratio * 100);

		this.progressBarTooltip.setText(`${targetWord}/${state.totalWords} (${percentage}%)`);
		this.progressBarTooltip.style.left = `${ratio * 100}%`;
		this.progressBarTooltip.removeClass('is-hidden');
	}

	private render() {
		const state = this.state;
		if (!state) return;

		this.contentEl.toggleClass('speed-reader-block-active', !!state.activeBlock);
		if (!state.activeBlock) {
			this.clearBlockCountdown();
		}
		this.renderWord(state);
		this.renderStats(state);
		this.renderProgress(state);
		this.renderContext(state);
		this.renderControls();
		this.renderSectionVisibility();
	}

	private renderWord(state: ReaderState) {
		this.wordContainer.empty();

		if (state.activeBlock) {
			this.renderBlock(state.activeBlock);
			return;
		}

		if (state.totalWords === 0) {
			this.wordContainer.setText('No text to display');
			return;
		}

		if (state.finished || state.chunk.length === 0) {
			const doneEl = this.wordContainer.createDiv({ cls: 'speed-reader-done' });
			doneEl.createSpan({ text: '✓', cls: 'speed-reader-done-icon' });
			doneEl.createSpan({ text: 'Reading finished', cls: 'speed-reader-done-title' });

			const metricsEl = doneEl.createDiv({ cls: 'speed-reader-summary-metrics' });

			const wordsMetric = metricsEl.createDiv({ cls: 'speed-reader-summary-item' });
			wordsMetric.createSpan({ cls: 'speed-reader-summary-value', text: String(state.totalWords) });
			wordsMetric.createSpan({ cls: 'speed-reader-summary-label', text: 'Words read' });

			const elapsedSec = Math.max(1, Math.round(state.elapsedTimeMs / 1000));
			const timeString = elapsedSec < 60 ? `${elapsedSec}s` : `${Math.floor(elapsedSec / 60)}m ${elapsedSec % 60}s`;
			const timeMetric = metricsEl.createDiv({ cls: 'speed-reader-summary-item' });
			timeMetric.createSpan({ cls: 'speed-reader-summary-value', text: timeString });
			timeMetric.createSpan({ cls: 'speed-reader-summary-label', text: 'Time taken' });

			const effectiveWpm = Math.round((state.totalWords / (state.elapsedTimeMs / 60000)) || state.currentWpm);
			const wpmMetric = metricsEl.createDiv({ cls: 'speed-reader-summary-item' });
			wpmMetric.createSpan({ cls: 'speed-reader-summary-value', text: String(effectiveWpm) });
			wpmMetric.createSpan({ cls: 'speed-reader-summary-label', text: 'Effective WPM' });

			const actionsEl = doneEl.createDiv({ cls: 'speed-reader-summary-actions' });
			const restartBtn = actionsEl.createEl('button', {
				cls: 'speed-reader-restart-btn',
				text: 'Read again'
			});
			restartBtn.addEventListener('click', () => {
				this.engine.restart();
				this.refocusContent();
			});

			const closeBtn = actionsEl.createEl('button', {
				cls: 'speed-reader-close-btn',
				text: 'Close'
			});
			closeBtn.addEventListener('click', () => {
				this.close();
			});
			return;
		}

		const wordWrapper = this.wordContainer.createDiv({ cls: 'speed-reader-word' });
		this.applyWordFit(wordWrapper, state.chunk);
		for (const word of state.chunk) {
			this.renderWordUnit(wordWrapper, word);
		}
	}

	private splitWord(word: WordData): { before: string; orp: string; after: string } {
		return {
			before: word.word.slice(0, word.orpIndex),
			orp: word.word.charAt(word.orpIndex),
			after: `${word.word.slice(word.orpIndex + 1)}${word.punctuation}`
		};
	}

	private renderWordUnit(parent: HTMLElement, word: WordData) {
		if (isRTL(word.word)) {
			const unit = parent.createSpan({ cls: 'speed-reader-word-unit speed-reader-word-rtl', attr: { dir: 'rtl' } });
			const { start, end } = this.measureOrpPosition(word.word, word.orpIndex, unit);
			unit.style.setProperty('--orp-start', `${start}%`);
			unit.style.setProperty('--orp-end', `${end}%`);
			unit.setText(word.word + word.punctuation);
			return;
		}

		const unit = parent.createSpan({ cls: 'speed-reader-word-unit' });
		const { before, orp, after } = this.splitWord(word);

		unit.createSpan({ cls: 'speed-reader-left', text: before });
		unit.createSpan({ cls: 'speed-reader-orp', text: orp });
		unit.createSpan({ cls: 'speed-reader-right', text: after });
	}

	private renderBlock(block: ReadingBlock) {
		const blockEl = this.wordContainer.createDiv({ cls: 'speed-reader-block' });

		const label = block.type === 'code' ? 'Code block'
			: block.type === 'math' ? 'Equation'
				: 'Table';
		blockEl.createDiv({ cls: 'speed-reader-block-label', text: label });

		const contentEl = blockEl.createDiv({ cls: 'speed-reader-block-content' });
		this.renderBlockContent(block, contentEl);

		const resumeBtn = blockEl.createEl('button', {
			cls: 'speed-reader-resume-btn',
			text: 'Continue reading'
		});
		resumeBtn.addEventListener('click', (event) => {
			event.stopPropagation();
			this.engine.resumeFromBlock();
			this.refocusContent();
		});

		if (this.settings.autoResumeSeconds > 0) {
			this.startBlockCountdown(blockEl);
		}
	}

	private startBlockCountdown(blockEl: HTMLElement) {
		const duration = this.settings.autoResumeSeconds;
		const hint = blockEl.createSpan({ cls: 'speed-reader-block-hint' });
		const deadline = Date.now() + duration * 1000;
		this.clearBlockCountdown();
		this.autoResumeCountdownId = window.setInterval(() => {
			const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
			hint.setText(`Continues automatically in ${remaining}s`);
			if (remaining <= 0) {
				this.clearBlockCountdown();
			}
		}, 250);
	}

	private clearBlockCountdown() {
		if (this.autoResumeCountdownId !== null) {
			window.clearInterval(this.autoResumeCountdownId);
			this.autoResumeCountdownId = null;
		}
	}

	private renderBlockContent(block: ReadingBlock, container: HTMLElement) {
		this.blockComponent?.unload();
		this.blockComponent = new Component();
		this.blockComponent.load();
		void MarkdownRenderer.render(this.app, block.content, container, this.sourcePath, this.blockComponent);
	}

	private refreshMetrics() {
		const cs = getComputedStyle(this.wordContainer);
		const padL = parseFloat(cs.paddingLeft) || 0;
		const padR = parseFloat(cs.paddingRight) || 0;
		this.availableWidth = this.wordContainer.clientWidth - padL - padR;
		// Read the font from a real word, so the fit is right for every font setting.
		const probe = this.wordContainer.createDiv({ cls: 'speed-reader-word' });
		this.fontFamily = getComputedStyle(probe).fontFamily || 'sans-serif';
		probe.remove();
		this.remPx = parseFloat(getComputedStyle(this.ownerDoc.documentElement).fontSize) || 16;
		this.lastMeasuredWidth = this.wordContainer.clientWidth;
		this.steadyFontSize = null;
	}

	private onContainerResize() {
		if (this.resizeScheduled) return;
		this.resizeScheduled = true;
		requestAnimationFrame(() => {
			this.resizeScheduled = false;
			if (!this.resizeObserver || !this.wordContainer.isConnected) return;
			if (this.wordContainer.clientWidth === this.lastMeasuredWidth) return;
			this.refreshMetrics();
			if (this.state) this.render();
		});
	}

	private getMeasureCtx(): CanvasRenderingContext2D | null {
		if (!this.measureCanvas) {
			this.measureCanvas = this.ownerDoc.createElement('canvas');
		}
		if (!this.measureCtx) {
			this.measureCtx = this.measureCanvas.getContext('2d');
		}
		return this.measureCtx;
	}

	private measurePart(text: string, weight: number): number {
		const ctx = this.getMeasureCtx();
		if (!ctx) return 0;
		ctx.font = `${weight} ${this.settings.fontSize}px ${this.fontFamily}`;
		// Added by hand, because not every canvas supports letterSpacing.
		const spacing = Array.from(text).length * this.settings.fontSize * this.settings.letterSpacing / 100;
		return ctx.measureText(text).width + spacing;
	}

	private measureWordParts(word: WordData): { left: number; orp: number; right: number } {
		const { before, orp, after } = this.splitWord(word);
		return {
			left: this.measurePart(before, HALF_WORD_WEIGHT),
			orp: this.measurePart(orp, ORP_WEIGHT),
			right: this.measurePart(after, HALF_WORD_WEIGHT)
		};
	}

	private getFitLimits() {
		return {
			baseFontSize: this.settings.fontSize,
			availableWidth: this.availableWidth,
			// Height is not constrained: the modal is content-sized and grows to
			// fit, so width is the only fit axis.
			availableHeight: 0,
			lineHeight: 0,
			minFontSize: MIN_WORD_FONT_SIZE,
			safety: FIT_SAFETY
		};
	}

	private fitPinnedWord(parts: { left: number; orp: number; right: number }) {
		return fitWordFont({
			...this.getFitLimits(),
			leftWidth: parts.left,
			orpWidth: parts.orp,
			rightWidth: parts.right,
			gap: 0,
			pinned: true
		});
	}

	private getSteadyFontSize(): number {
		if (this.steadyFontSize === null) {
			const sizeByWord = new Map<string, number>();
			const sizes = this.engine.getWords().map((word) => {
				const key = `${word.orpIndex}:${word.word}${word.punctuation}`;
				let size = sizeByWord.get(key);
				if (size === undefined) {
					size = this.fitPinnedWord(this.measureWordParts(word)).fontSize;
					sizeByWord.set(key, size);
				}
				return size;
			});
			this.steadyFontSize = pickSteadyFontSize(sizes, this.settings.fontSize);
		}
		return this.steadyFontSize;
	}

	private applyWordFit(wordWrapper: HTMLElement, chunk: WordData[]) {

		if (chunk.length === 1) {
			const word = chunk[0];
			if (!word) return;
			const parts = this.measureWordParts(word);
			const steady = this.getSteadyFontSize();
			const pinned = this.fitPinnedWord(parts);
			if (!pinned.wrap && pinned.fontSize >= steady) {
				wordWrapper.style.fontSize = `${steady}px`;
				wordWrapper.addClass('is-pinned');
				return;
			}
			// Too long to pin at the steady size: center the whole word instead,
			// which needs less room, and shrink only if that is still too wide.
			const centered = fitWordFont({
				...this.getFitLimits(),
				leftWidth: parts.left + parts.orp + parts.right,
				orpWidth: 0,
				rightWidth: 0,
				gap: 0,
				pinned: false
			});
			wordWrapper.style.fontSize = `${Math.min(steady, centered.fontSize)}px`;
			wordWrapper.addClass('is-wrapping');
			return;
		}

		let totalTextWidth = 0;
		for (const word of chunk) {
			const parts = this.measureWordParts(word);
			totalTextWidth += parts.left + parts.orp + parts.right;
		}
		const gapPx = WORD_GAP_REM * this.remPx * (chunk.length - 1);
		const fit = fitWordFont({
			...this.getFitLimits(),
			leftWidth: totalTextWidth,
			orpWidth: 0,
			rightWidth: 0,
			gap: gapPx,
			pinned: false
		});
		wordWrapper.style.fontSize = `${fit.fontSize}px`;
	}

	private measureOrpPosition(word: string, orpIndex: number, el: HTMLElement): { start: number; end: number } {
		const ctx = this.getMeasureCtx();
		if (!ctx) {
			const len = word.length;
			return { start: ((len - 1 - orpIndex) / len) * 100, end: ((len - orpIndex) / len) * 100 };
		}
		ctx.font = getComputedStyle(el).font;
		const before = word.slice(0, orpIndex);
		const orp = word.charAt(orpIndex);
		const beforeWidth = ctx.measureText(before).width;
		const orpWidth = ctx.measureText(orp).width;
		const totalWidth = beforeWidth + orpWidth + ctx.measureText(word.slice(orpIndex + 1)).width;
		if (totalWidth <= 0) return { start: 50, end: 60 };
		const ltrStart = (beforeWidth / totalWidth) * 100;
		const ltrEnd = ((beforeWidth + orpWidth) / totalWidth) * 100;
		return { start: 100 - ltrEnd, end: 100 - ltrStart };
	} 

	private renderStats(state: ReaderState) {
		this.statsEl.toggleClass('is-hidden', !this.settings.showStats);
		if (!this.settings.showStats) {
			return;
		}

		const parts = this.statsParts ??= this.buildStats();
		if (parts.showsPause !== state.isPlaying) {
			parts.showsPause = state.isPlaying;
			setIcon(parts.playPause, state.isPlaying ? 'pause' : 'play');
			parts.playPause.setAttribute('aria-label', state.isPlaying ? 'Pause' : 'Play');
		}
		this.updateText(parts.wpm, String(Math.round(state.currentWpm)));
		this.updateText(parts.time, formatRemainingTime(state.timeRemainingMs));

		if (state.currentHeading) {
			parts.headingBadge ??= this.statsEl.createSpan({ cls: 'speed-reader-heading-badge' });
			this.updateText(parts.headingBadge, state.currentHeading.text);
		} else {
			parts.headingBadge?.remove();
			parts.headingBadge = null;
		}
	}

	// Built once and then updated in place. Recreating the buttons on every word
	// drops any tap or click that is still in progress when the word changes.
	private buildStats(): StatsParts {
		const playPause = this.statsEl.createEl('button', { cls: 'speed-reader-play-btn' });
		this.onPress(playPause, () => {
			this.engine.togglePlayPause();
			this.refocusContent();
		});

		const back = this.statsEl.createEl('button', {
			cls: 'speed-reader-back-btn',
			attr: { 'aria-label': `Back ${BACK_WORDS} words` }
		});
		setIcon(back, 'rotate-ccw');
		back.createSpan({ cls: 'speed-reader-back-count', text: String(BACK_WORDS) });
		this.onPress(back, () => { this.engine.rewind(BACK_WORDS); this.refocusContent(); });

		const speedGroup = this.statsEl.createDiv({ cls: 'speed-reader-speed-control' });
		const decrease = speedGroup.createEl('button', { cls: 'speed-reader-speed-btn', text: '−', attr: { 'aria-label': 'Slower' } });
		this.onPress(decrease, () => { this.adjustWpm(-25); this.refocusContent(); });
		const wpmGroup = speedGroup.createDiv({ cls: 'speed-reader-wpm-group' });
		const wpm = wpmGroup.createSpan({ cls: 'speed-reader-wpm' });
		wpmGroup.createSpan({ cls: 'speed-reader-wpm-label', text: 'WPM' });
		const increase = speedGroup.createEl('button', { cls: 'speed-reader-speed-btn', text: '+', attr: { 'aria-label': 'Faster' } });
		this.onPress(increase, () => { this.adjustWpm(25); this.refocusContent(); });

		const progressInfo = this.statsEl.createDiv({ cls: 'speed-reader-progress-info' });
		const time = progressInfo.createSpan({ cls: 'speed-reader-time' });

		return { playPause, showsPause: null, wpm, time, headingBadge: null };
	}

	// A handled touch must not also arrive as a click.
	private registerTouchGuards() {
		this.contentEl.addEventListener('pointerdown', () => { this.lastTouch = -Infinity; }, { capture: true });
		this.contentEl.addEventListener('pointerup', (event) => {
			if (this.lastTouch > -Infinity) this.lastTouch = event.timeStamp;
		}, { capture: true });
		this.contentEl.addEventListener('touchend', (event) => {
			if (this.lastTouch > -Infinity && event.cancelable) event.preventDefault();
		}, { passive: false });
	}

	// Touch acts on contact. iOS can drop the click that should follow a tap when
	// the page changes at the same moment, which happens on every word here.
	private onPress(
		el: HTMLElement,
		action: (event: MouseEvent) => void,
		actsOnTouch: (event: PointerEvent) => boolean = () => true
	) {
		el.addEventListener('pointerdown', (event) => {
			if (event.pointerType === 'mouse' || !event.isPrimary || !actsOnTouch(event)) return;
			this.lastTouch = event.timeStamp;
			action(event);
		});
		el.addEventListener('click', (event) => {
			if (event.timeStamp - this.lastTouch < TOUCH_CLICK_WINDOW_MS) return;
			action(event);
		});
	}

	private updateText(el: HTMLElement, text: string) {
		if (el.textContent !== text) {
			el.setText(text);
		}
	}

	private renderProgress(state: ReaderState) {
		this.progressBarContainer.toggleClass('is-hidden', !this.settings.showProgress);
		if (!this.settings.showProgress) {
			return;
		}

		this.progressBarFill.style.width = `${Math.min(state.progress, 100)}%`;
	}

	private renderContext(state: ReaderState) {
		this.contextEl.toggleClass('is-hidden', !this.settings.showContext);
		if (!this.settings.showContext || state.finished) {
			this.contextEl.empty();
			return;
		}

		const context = this.engine.getContext(this.settings.contextWords);
		this.contextEl.empty();

		this.contextEl.createSpan({
			cls: 'speed-reader-context-before',
			text: context.before.join(' ')
		});
		this.contextEl.createSpan({ cls: 'speed-reader-context-current', text: ' • ' });
		this.contextEl.createSpan({
			cls: 'speed-reader-context-after',
			text: context.after.join(' ')
		});
	}

	private renderSectionVisibility() {
		const hasHeadings = this.engine.getHeadings().length > 0;
		this.sectionSelect?.toggleClass('is-hidden', !hasHeadings);
	}

	private renderControls() {
		this.controlsEl.empty();
		if (this.state?.activeBlock) {
			this.createKeyHint('Space/Enter', 'continue');
			return;
		}
		if (this.focusMode) {
			this.controlsEl.createSpan({ text: 'Focus mode • ' });
			this.createKeyHint('F', 'exit');
			return;
		}

		this.createKeyHint('Space', 'play/pause');
		this.controlsEl.createSpan({ text: ' • ' });
		this.createKeyHint('R', 'restart');
		this.controlsEl.createSpan({ text: ' • ' });
		this.createKeyHint('←/→', 'skip');
		this.controlsEl.createSpan({ text: ' • ' });
		this.createKeyHint('[/]', 'section');
		this.controlsEl.createSpan({ text: ' • ' });
		this.createKeyHint('↑/↓', 'speed');
		this.controlsEl.createSpan({ text: ' • ' });
		this.createKeyHint('F', 'focus');
	}

	private createKeyHint(key: string, action: string) {
		const kbd = this.controlsEl.createEl('kbd');
		kbd.setText(key);
		this.controlsEl.createSpan({ text: ` ${action}` });
	}
}
