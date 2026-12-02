import {
  Component,
  ElementRef,
  ViewEncapsulation,
  afterRenderEffect,
  computed,
  effect,
  inject,
  OnDestroy,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import { copyText } from '../clipboard';
import { NG_POINT_CONFIG } from '../config';
import { assembleBlocks } from '../format';
import { isMacPlatform } from '../platform';
import type { NgPointQueueEntry } from '../types';
import { NG_POINT_SESSION } from './tokens';
import type { SelectionCard } from './session';

const PANEL_WIDTH = 440;
/** Width floor per card in the horizontal cards row (plus the 8px gap). */
const CARD_MIN_WIDTH = 260;
// Fallback only until the first real measure (below); jsdom reports 0.
const PANEL_HEIGHT_FALLBACK = 520;
/** How long the post-copy toast stays visible after the panel closes. */
const TOAST_MS = 2000;

function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), Math.max(low, high));
}

/**
 * ng-point overlay panel — a NON-modal inspector dialog.
 *
 * The user keeps working in the page while the panel is open (Alt+Shift+Click
 * adds more elements), so `showModal()` must never be used: it would make the
 * page inert. The native `<dialog>` element is opened non-modally, which
 * provides the dialog semantics natively (no role="dialog"/aria-modal needed).
 */
@Component({
  selector: 'ng-point-overlay',
  template: `
    <dialog
      #panel
      class="ng-point-panel"
      [class.ng-point-dragging]="dragging()"
      [attr.open]="session.open() ? '' : null"
      [style.width.px]="panelWidth()"
      [style.left.px]="panelLeft()"
      [style.top.px]="panelTop()"
      (keydown)="onPanelKeydown($event)"
      aria-labelledby="ng-point-title"
    >
      <header class="ng-point-head" (pointerdown)="beginDrag($event)">
        <div>
          <h2 id="ng-point-title" class="ng-point-title">
            <svg
              class="ng-point-mark"
              width="15"
              height="15"
              viewBox="0 0 32 32"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M4 11.5V4h7.5"
                stroke="var(--ng-point-pick)"
                stroke-width="2.8"
                stroke-linecap="square"
                stroke-linejoin="miter"
              />
              <path
                d="M20.5 4H28v7.5M4 20.5V28h7.5"
                stroke="currentColor"
                stroke-width="2.8"
                stroke-linecap="square"
                stroke-linejoin="miter"
              />
              <path d="M9.5 9.5L28.5 16.5L19.5 19.5Z" fill="#FF2E82" />
              <path d="M9.5 9.5L19.5 19.5L16.5 28.5Z" fill="#D40F62" />
            </svg>ng-point
          </h2>
          @if (session.cards().length > 0) {
            <p class="ng-point-hint">{{ hint() }}</p>
          }
        </div>
        <button
          type="button"
          class="ng-point-icon-btn"
          (click)="close()"
          aria-label="Close ng-point panel (Escape)"
        >
          ✕
        </button>
      </header>

      <div class="ng-point-scroll">
        @if (session.cards().length === 0) {
          <p class="ng-point-empty">Nothing selected — {{ pickHint() }} another element.</p>
        }

        <div class="ng-point-cards">
          @for (card of session.cards(); track card.id; let i = $index) {
            <article
              class="ng-point-card"
              [class.ng-point-card-active]="session.activeId() === card.id"
              (click)="activate(card.id)"
            >
              <header class="ng-point-card-head">
                <span class="ng-point-card-name">
                  {{ card.context.component?.name ?? '(no component)' }}
                </span>
                <span class="ng-point-card-actions">
                  <button
                    type="button"
                    class="ng-point-icon-btn"
                    (click)="retarget(card, 'up')"
                    aria-label="Retarget selection {{ i + 1 }} to parent element"
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    class="ng-point-icon-btn"
                    (click)="retarget(card, 'down')"
                    aria-label="Retarget selection {{ i + 1 }} to first child element"
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    class="ng-point-text-btn"
                    (click)="copyCard(card, i)"
                    aria-label="Copy context block {{ i + 1 }} only, without queueing"
                  >
                    copy
                  </button>
                  <button
                    type="button"
                    class="ng-point-icon-btn ng-point-remove"
                    (click)="remove(card.id)"
                    aria-label="Remove selection {{ i + 1 }}"
                  >
                    ✕
                  </button>
                </span>
              </header>
              <div class="ng-point-card-meta">
                @if (card.context.component; as comp) {
                  <span class="ng-point-card-file" [attr.title]="comp.file + ':' + comp.line">
                    {{ comp.file }}:{{ comp.line }}
                  </span>
                }
                @if (card.context.sensitive) {
                  <span class="ng-point-badge">sensitive</span>
                }
                @if (session.hasSecretWarning(card)) {
                  <span class="ng-point-badge ng-point-badge-warn" role="status">
                    possible secret
                  </span>
                }
              </div>

              <label class="ng-point-label" [attr.for]="'ng-point-block-' + i">
                context block
                <button
                  type="button"
                  class="ng-point-text-btn ng-point-regen"
                  (click)="card.regenerate()"
                >
                  regenerate
                </button>
              </label>
              <textarea
                class="ng-point-block"
                [id]="'ng-point-block-' + i"
                rows="8"
                spellcheck="false"
                [value]="card.blockText()"
                (input)="onBlockInput(card, $event)"
                [attr.aria-label]="'Context block for selection ' + (i + 1) + ' (editable)'"
              ></textarea>

              <label class="ng-point-label" [attr.for]="'ng-point-instr-' + i">
                instruction (optional)
              </label>
              <input
                #instrInput
                class="ng-point-instr"
                [id]="'ng-point-instr-' + i"
                type="text"
                placeholder="e.g. make this disabled when form is invalid"
                autocomplete="off"
                [value]="card.instruction()"
                (input)="onInstructionInput(card, $event)"
                (keydown)="onInstructionKeydown(card, $event, i)"
              />
            </article>
          }
        </div>

        @if (session.queue.entries().length > 0) {
          <section class="ng-point-queue" aria-labelledby="ng-point-queue-title">
            <h3 id="ng-point-queue-title">
              recent {{ session.queue.entries().length }}/{{ config.maxQueueEntries }}
              <button
                type="button"
                class="ng-point-text-btn ng-point-copy-queue"
                (click)="copyAllQueued()"
              >
                copy all
              </button>
            </h3>
            <ul class="ng-point-queue-list">
              @for (entry of session.queue.entries(); track entry.id) {
                <li class="ng-point-queue-item">
                  <span class="ng-point-q-name">{{ entry.component }}</span>
                  <span class="ng-point-q-file">{{ entry.file }}</span>
                  <span class="ng-point-q-actions">
                    <button
                      type="button"
                      class="ng-point-text-btn"
                      (click)="copyEntry(entry)"
                      aria-label="Copy queued context for {{ entry.component }}"
                    >
                      copy
                    </button>
                    <button
                      type="button"
                      class="ng-point-icon-btn ng-point-remove"
                      (click)="removeEntry(entry)"
                      aria-label="Remove queued context for {{ entry.component }}"
                    >
                      ✕
                    </button>
                  </span>
                </li>
              }
            </ul>
            <button type="button" class="ng-point-text-btn ng-point-clear" (click)="clearQueue()">
              clear all
            </button>
          </section>
        }
      </div>

      <footer class="ng-point-foot">
        <button
          type="button"
          class="ng-point-commit"
          (click)="commitAll()"
          [disabled]="session.cards().length === 0"
        >
          Copy and queue (Enter)
        </button>
        <p class="ng-point-status" role="status">{{ statusLine() }}</p>
      </footer>
    </dialog>
    <p class="ng-point-toast" [class.ng-point-toast-show]="toastText() !== ''" role="status">
      <svg
        class="ng-point-mark"
        width="13"
        height="13"
        viewBox="0 0 32 32"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M4 11.5V4h7.5"
          stroke="var(--ng-point-pick)"
          stroke-width="2.8"
          stroke-linecap="square"
          stroke-linejoin="miter"
        />
        <path
          d="M20.5 4H28v7.5M4 20.5V28h7.5"
          stroke="currentColor"
          stroke-width="2.8"
          stroke-linecap="square"
          stroke-linejoin="miter"
        />
        <path d="M9.5 9.5L28.5 16.5L19.5 19.5Z" fill="#FF2E82" />
        <path d="M9.5 9.5L19.5 19.5L16.5 28.5Z" fill="#D40F62" />
      </svg>{{ toastText() }}
    </p>
  `,
  styles: `
    .ng-point-panel,
    .ng-point-toast {
      --ng-point-bg: #14141b;
      --ng-point-surface: #1d1d27;
      --ng-point-inset: #0e0e15;
      --ng-point-text: #e9e9f2;
      --ng-point-muted: #8f8fa3;
      --ng-point-border: #2c2c3a;
      --ng-point-accent: #d40f62;
      --ng-point-pick: #ffc53d;
      --ng-point-danger: #ff8080;
      --ng-point-warn: #ffb84d;
    }

    .ng-point-panel {
      position: fixed;
      inset: auto;
      z-index: 2147483646;
      display: none;
      flex-direction: column;
      gap: 10px;
      width: min(440px, calc(100vw - 24px));
      max-height: calc(100vh - 16px);
      max-height: calc(100dvh - 16px);
      margin: 0;
      padding: 12px;
      border: 1px solid var(--ng-point-border);
      background: var(--ng-point-bg);
      color: var(--ng-point-text);
      font: 12.5px/1.5 ui-monospace, 'SF Mono', 'Cascadia Mono', Menlo, Consolas, monospace;
      box-shadow: 0 16px 48px rgb(0 0 0 / 50%);
      overscroll-behavior: contain;
    }

    .ng-point-panel[open] {
      display: flex;
    }

    @media (prefers-color-scheme: light) {
      .ng-point-panel,
      .ng-point-toast {
        --ng-point-bg: #ffffff;
        --ng-point-surface: #f2f2f6;
        --ng-point-inset: #e9e9ef;
        --ng-point-text: #1c1c24;
        --ng-point-muted: #6a6a7e;
        --ng-point-border: #d8d8e2;
        --ng-point-accent: #d40f62;
        --ng-point-pick: #d99100;
        --ng-point-danger: #b3261e;
        --ng-point-warn: #92600a;
      }
    }

    .ng-point-panel :where(button, textarea, input):focus-visible {
      outline: 2px solid var(--ng-point-accent);
      outline-offset: 2px;
    }

    .ng-point-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
      cursor: grab;
      touch-action: none;
    }

    .ng-point-panel.ng-point-dragging,
    .ng-point-panel.ng-point-dragging * {
      cursor: grabbing;
      user-select: none;
    }

    .ng-point-title {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin: 0;
      font-size: 13px;
      font-weight: 700;
      letter-spacing: 0.4px;
    }

    .ng-point-mark {
      display: block;
      flex: none;
    }

    .ng-point-hint,
    .ng-point-empty {
      margin: 3px 0 0;
      color: var(--ng-point-muted);
      font-size: 10.5px;
      line-height: 1.45;
    }

    .ng-point-empty {
      padding-block: 6px 2px;
    }

    .ng-point-scroll {
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
      gap: 10px;
      overflow-y: auto;
    }

    .ng-point-cards {
      display: flex;
      flex-direction: row;
      gap: 8px;
      min-height: 40px;
      padding-inline-end: 2px;
      /* When the panel hits the viewport edge, the row scrolls instead of
         shrinking cards past their floor. */
      overflow-x: auto;
    }

    .ng-point-card {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 10px;
      border: 1px solid var(--ng-point-border);
      background: var(--ng-point-surface);
      cursor: pointer;
      /* Equal share of the widened panel, never below the floor. */
      flex: 1 1 0;
      min-width: 260px;
    }

    .ng-point-card-active {
      border-color: var(--ng-point-accent);
    }

    .ng-point-card-head {
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .ng-point-card-name {
      font-weight: 600;
      /* Narrow cards: long component names ellipsize instead of wrapping. */
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .ng-point-card-actions {
      margin-inline-start: auto;
      display: flex;
      gap: 2px;
    }

    /* Provenance line: the file:line the user picked for, on top of the card
       instead of buried in the block text. Badges are plain text metadata —
       no pill chrome. */
    .ng-point-card-meta {
      display: flex;
      align-items: baseline;
      gap: 8px;
      min-width: 0;
    }

    .ng-point-card-file {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--ng-point-muted);
      font-size: 10.5px;
    }

    .ng-point-badge {
      color: var(--ng-point-warn);
      font-size: 10.5px;
      white-space: nowrap;
    }

    .ng-point-badge-warn {
      font-weight: 700;
    }

    .ng-point-label {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-top: 2px;
      color: var(--ng-point-muted);
      font-size: 10.5px;
    }

    /* Fields are borderless insets: the card is the only box; a field reads
       as a darker writing surface inside it. */
    .ng-point-block,
    .ng-point-instr {
      width: 100%;
      padding: 6px 8px;
      border: none;
      background: var(--ng-point-inset);
      color: var(--ng-point-text);
      font: inherit;
    }

    .ng-point-block {
      resize: vertical;
      white-space: pre;
    }

    /* Ghost actions: no box until hover, so the component name owns the card
       header and queue rows stay quiet. */
    .ng-point-icon-btn,
    .ng-point-text-btn {
      min-block-size: 22px;
      min-inline-size: 22px;
      padding: 1px 7px;
      border: none;
      background: transparent;
      color: var(--ng-point-muted);
      font: inherit;
      cursor: pointer;
      transition: background 0.12s, color 0.12s;
    }

    .ng-point-icon-btn:hover,
    .ng-point-text-btn:hover {
      background: var(--ng-point-bg);
      color: var(--ng-point-text);
    }

    .ng-point-text-btn {
      font-size: 10.5px;
    }

    .ng-point-remove:hover {
      background: var(--ng-point-bg);
      color: var(--ng-point-danger);
    }

    .ng-point-regen {
      margin-inline-start: auto;
    }

    /* The one loud element: committing carries the brand accent. */
    .ng-point-commit {
      min-block-size: 28px;
      padding: 4px 14px;
      border: 1px solid var(--ng-point-accent);
      background: var(--ng-point-accent);
      color: #ffffff;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
    }

    .ng-point-commit:hover:not(:disabled) {
      filter: brightness(1.12);
    }

    .ng-point-commit:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .ng-point-foot {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .ng-point-status {
      flex: 1 1 160px;
      margin: 0;
      color: var(--ng-point-muted);
      font-size: 11px;
      min-height: 18px;
    }

    /* The queue renders only when it has entries; nothing announces emptiness. */
    .ng-point-queue {
      border-top: 1px solid var(--ng-point-border);
      padding-top: 8px;
    }

    .ng-point-queue h3 {
      display: flex;
      align-items: center;
      gap: 8px;
      margin: 0 0 6px;
      font-size: 10.5px;
      font-weight: 400;
      color: var(--ng-point-muted);
    }

    .ng-point-copy-queue {
      margin-inline-start: auto;
    }

    .ng-point-queue-list {
      list-style: none;
      margin: 0 0 6px;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 2px;
      max-height: 96px;
      overflow-y: auto;
    }

    .ng-point-queue-item {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
    }

    .ng-point-q-name {
      font-weight: 600;
    }

    .ng-point-q-file {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--ng-point-muted);
    }

    .ng-point-q-actions {
      display: flex;
      gap: 2px;
    }

    .ng-point-clear {
      color: var(--ng-point-danger);
    }

    .ng-point-clear:hover {
      background: var(--ng-point-bg);
      color: var(--ng-point-danger);
    }

    /* Post-close copy confirmation: rendered OUTSIDE the <dialog> so it stays
       visible after Enter closes the panel. Never interactive. */
    .ng-point-toast {
      position: fixed;
      left: 50%;
      bottom: 20px;
      z-index: 2147483646;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin: 0;
      padding: 7px 12px;
      border: 1px solid var(--ng-point-border);
      background: var(--ng-point-surface);
      color: var(--ng-point-text);
      font: 12px/1.4 ui-monospace, 'SF Mono', 'Cascadia Mono', Menlo, Consolas, monospace;
      white-space: nowrap;
      box-shadow: 0 8px 24px rgb(0 0 0 / 45%);
      pointer-events: none;
      opacity: 0;
      visibility: hidden;
      transform: translate(-50%, 6px);
      transition:
        opacity 0.15s ease,
        transform 0.15s ease,
        visibility 0.15s;
    }

    .ng-point-toast-show {
      opacity: 1;
      visibility: visible;
      transform: translate(-50%, 0);
    }

    @media (prefers-reduced-motion: reduce) {
      .ng-point-panel,
      .ng-point-panel *,
      .ng-point-toast {
        transition: none !important;
        animation: none !important;
      }
    }
  `,
  encapsulation: ViewEncapsulation.None,
})
export class NgPointOverlayComponent implements OnDestroy {
  protected readonly session = inject(NG_POINT_SESSION);
  protected readonly config = inject(NG_POINT_CONFIG);

  private readonly panelEl = viewChild<ElementRef<HTMLDialogElement>>('panel');
  private readonly instructionInputs = viewChildren<ElementRef<HTMLInputElement>>('instrInput');
  private readonly statusText = signal('');
  /** The panel's status line: component feedback first, then pick-suppression notices. */
  protected readonly statusLine = computed(() => this.statusText() || this.session.notice());
  /** Post-close copy confirmation (rendered outside the dialog; '' hides it). */
  protected readonly toastText = signal('');
  private toastTimer: ReturnType<typeof setTimeout> | undefined;
  private lastToast = '';
  /** Real rendered height, measured after each render; fallback until then. */
  private readonly panelHeight = signal(PANEL_HEIGHT_FALLBACK);
  private readonly viewportW = signal(globalThis.innerWidth ?? 1024);
  private readonly viewportH = signal(globalThis.innerHeight ?? 768);
  protected readonly dragging = signal(false);
  private readonly resizeListener: () => void = () => {
    this.viewportW.set(globalThis.innerWidth ?? 1024);
    this.viewportH.set(globalThis.innerHeight ?? 768);
  };
  private lastStatus = '';
  private lastCardCount = 0;
  private wasOpen = false;
  private previousFocus: HTMLElement | null = null;

  /**
   * Panel width: one card keeps the compact 440px base; each additional card
   * widens the panel by a card slot, up to the viewport edge, where the
   * cards row takes over with horizontal scrolling.
   */
  protected readonly panelWidth = computed(() => {
    const count = this.session.cards().length;
    const viewport = this.viewportW();
    const desired = PANEL_WIDTH + Math.max(0, count - 1) * (CARD_MIN_WIDTH + 8);
    return Math.min(desired, Math.max(8, viewport - 16));
  });

  protected readonly panelLeft = computed(() => {
    const viewport = this.viewportW();
    return clamp(this.session.positionX() + 12, 8, Math.max(8, viewport - this.panelWidth() - 8));
  });

  protected readonly panelTop = computed(() => {
    const viewport = this.viewportH();
    return clamp(this.session.positionY() + 12, 8, viewport - this.panelHeight() - 8);
  });

  constructor() {
    // Focus management: move focus to the newest card's instruction input and
    // restore focus to the invoker when the session closes (non-modal dialogs
    // do not do this natively).
    effect(() => {
      const open = this.session.open();
      const count = this.session.cards().length;
      const inputs = this.instructionInputs();
      if (open && !this.wasOpen) {
        this.previousFocus =
          globalThis.document?.activeElement instanceof HTMLElement
            ? globalThis.document.activeElement
            : null;
      }
      if (open && count > this.lastCardCount && inputs.length > 0) {
        inputs[Math.min(count, inputs.length) - 1]?.nativeElement.focus();
      }
      if (!open && this.wasOpen && this.previousFocus) {
        this.previousFocus.focus();
      }
      this.wasOpen = open;
      this.lastCardCount = count;
    });

    // Measure the real panel height after each render so the position clamp
    // keeps the WHOLE panel on screen, footer included. jsdom reports 0 for
    // offsetHeight, so the fallback value stays in unit tests.
    afterRenderEffect(() => {
      const el = this.panelEl()?.nativeElement;
      const height = el?.offsetHeight ?? 0;
      if (height > 0 && height !== this.panelHeight()) {
        this.panelHeight.set(height);
      }
    });

    globalThis.addEventListener('resize', this.resizeListener);
  }

  ngOnDestroy(): void {
    globalThis.removeEventListener('resize', this.resizeListener);
    clearTimeout(this.toastTimer);
  }

  /**
   * Keycap label for the pick modifier: "option" on Apple keyboards, "Alt"
   * elsewhere. Purely cosmetic — the listened-for event property is `altKey`
   * on every platform.
   */
  private readonly altLabel = isMacPlatform() ? 'Option' : 'Alt';

  /** The bare pick gesture, used inline in the empty-state direction. */
  protected pickHint(): string {
    return this.config.activationModifier === 'alt' ? `${this.altLabel}+Click` : 'Ctrl+Shift+Click';
  }

  /** One-line key legend, shown while there are cards to act on. */
  protected hint(): string {
    const pick =
      this.config.activationModifier === 'alt' ? `${this.altLabel}+click` : 'ctrl+shift+click';
    const add =
      this.config.activationModifier === 'alt'
        ? `${this.altLabel}+shift+click`
        : `ctrl+shift+${this.altLabel}+click`;
    return `${pick} pick · ${add} add · enter copy · esc`;
  }

  /** Header drag: pointer-captured moves update the panel position, clamped. */
  protected beginDrag(event: PointerEvent): void {
    if ((event.target as HTMLElement | null)?.closest('button')) {
      return; // the close button stays clickable
    }
    event.preventDefault();
    const el = event.currentTarget as HTMLElement;
    const startX = event.clientX;
    const startY = event.clientY;
    const originX = this.session.positionX();
    const originY = this.session.positionY();
    try {
      el.setPointerCapture?.(event.pointerId);
    } catch {
      // no active pointer (e.g. jsdom) — dragging still works via listeners
    }
    this.dragging.set(true);
    const move = (e: PointerEvent) => {
      this.session.moveTo(
        originX + (e.clientX - startX),
        originY + (e.clientY - startY),
        this.viewportW(),
        this.viewportH(),
        this.panelHeight(),
        this.panelWidth(),
      );
    };
    const stop = (e: PointerEvent) => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', stop);
      el.removeEventListener('pointercancel', stop);
      try {
        el.releasePointerCapture?.(e.pointerId);
      } catch {
        // capture already released or never set
      }
      this.dragging.set(false);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', stop);
    el.addEventListener('pointercancel', stop);
  }

  protected activate(id: string): void {
    this.session.activate(id);
  }

  protected remove(id: string): void {
    this.session.removeCard(id);
  }

  protected retarget(card: SelectionCard, direction: 'up' | 'down'): void {
    this.session.retarget(card.id, direction);
  }

  protected onBlockInput(card: SelectionCard, event: Event): void {
    card.setBlockText((event.target as HTMLTextAreaElement).value);
  }

  protected onInstructionInput(card: SelectionCard, event: Event): void {
    card.setInstruction((event.target as HTMLInputElement).value);
  }

  protected onInstructionKeydown(card: SelectionCard, event: KeyboardEvent, index: number): void {
    if (event.key !== 'Enter') {
      return;
    }
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      void this.copyCard(card, index);
    } else {
      void this.commitAll();
    }
  }

  /**
   * Panel-level Enter: committing works with no instruction typed, from
   * anywhere on the panel. The focused instruction input handles its own
   * Enter first (defaultPrevented), textareas keep Enter as newline, and
   * buttons keep their native activation.
   */
  protected onPanelKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented) {
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    const tag = (event.target as HTMLElement | null)?.tagName;
    if (tag === 'TEXTAREA' || tag === 'BUTTON') {
      return;
    }
    event.preventDefault();
    void this.commitAll();
  }

  /** Commit: copy every block, queue each as its own entry, close. */
  protected async commitAll(): Promise<void> {
    const cards = this.session.cards();
    if (cards.length === 0) {
      return;
    }
    const entries = this.session.entries();
    const copied = await copyText(this.session.assembledBlocks());
    if (!copied) {
      this.setStatus(
        'Copy failed — clipboard unavailable. Edit/copy blocks manually, then press Esc.',
      );
      return;
    }
    this.session.queue.addMany(entries);
    this.showToast(
      `copied — ${entries.length} context${entries.length === 1 ? '' : 's'} queued`,
    );
    this.session.close();
  }

  /** Copies a single block without queueing (Ctrl+Enter / per-card copy). */
  protected async copyCard(card: SelectionCard, index: number): Promise<void> {
    const ok = await copyText(card.blockText());
    this.setStatus(
      ok ? `Copied block ${index + 1} (not queued).` : `Copy failed for block ${index + 1}.`,
    );
  }

  protected async copyEntry(entry: NgPointQueueEntry): Promise<void> {
    const ok = await copyText(entry.block);
    this.setStatus(ok ? `Copied queued context for ${entry.component}.` : 'Copy failed.');
  }

  protected removeEntry(entry: NgPointQueueEntry): void {
    this.session.queue.remove(entry.id);
    this.setStatus(`Removed queued context for ${entry.component}.`);
  }

  protected clearQueue(): void {
    const count = this.session.queue.entries().length;
    this.session.queue.clear();
    this.setStatus(count ? 'Cleared the local queue.' : 'Queue already empty.');
  }

  /** Copies every queued entry as one joined block — the whole recent queue. */
  protected copyAllQueued(): void {
    const entries = this.session.queue.entries();
    if (entries.length === 0) {
      return;
    }
    void copyText(assembleBlocks(entries.map((entry) => entry.block))).then((ok) => {
      this.setStatus(ok ? `Copied all ${entries.length} queued context(s).` : 'Copy failed.');
    });
  }

  protected close(): void {
    this.session.close();
  }

  /**
   * Live-region feedback. A trailing no-break space is appended when the same
   * message repeats so screen readers (VoiceOver) re-announce it; the region
   * itself is always present in the accessibility tree.
   */
  private setStatus(message: string): void {
    let text = message;
    if (text === this.lastStatus) {
      text += ' ';
    }
    this.lastStatus = text;
    this.statusText.set(text);
  }

  /**
   * Shows the post-close toast (same repeat-message re-announce trick as
   * setStatus) and restarts its single auto-hide timer — rapid repeat
   * commits update the text in place instead of stacking toasts.
   */
  private showToast(message: string): void {
    let text = message;
    if (text === this.lastToast) {
      text += ' ';
    }
    this.lastToast = text;
    this.toastText.set(text);
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.toastText.set(''), TOAST_MS);
  }
}
