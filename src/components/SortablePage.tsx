"use client";

/**
 * SortablePage — a single draggable / rotatable / removable page card.
 *
 * Purely presentational: the parent `PdfEditor` owns all state (including
 * `rotation`, `orientation` and `displayThumbnail`) and passes down the
 * handlers. This component must not import pdf.js or pdf-lib — it only
 * renders the baked thumbnail inside an export-accurate page frame and
 * forwards user intent through the callback props.
 *
 * Drag behavior comes from `@dnd-kit/sortable` — the drag handle is the
 * card body, not the whole element, so that the icon buttons (rotate /
 * delete) in the corner remain clickable. See the `onPointerDown
 * stopPropagation` calls below for the relevant mechanism.
 */

import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  memo,
  useEffect,
  useRef,
  type CSSProperties,
  type MouseEvent,
  type KeyboardEvent,
} from "react";

import type { PageAnnotation } from "@/lib/annotations";
import type { Edge } from "@/lib/insert-place";
import { watchPageVisibility } from "@/lib/visible-pages";

/** Page rotation is always a multiple of 90° and wraps at 360°. */
export type Rotation = 0 | 90 | 180 | 270;

/**
 * Orientation of the exported page frame. Portrait = tall, landscape =
 * wide. Persisted per-page so a mixed deck can export each page in its
 * "natural" orientation by default (landscape photos → landscape pages)
 * while letting the user override with the whole-page rotate button.
 */
export type Orientation = "portrait" | "landscape";

export type PageItem = {
  id: string;
  /** Identifier of the originating source (PDF or image). */
  sourceId: string;
  /** Zero-based index within the originating source (0 for single-image sources). */
  sourcePageIndex: number;
  /** Short human-readable label, e.g. "doc.pdf · p.3" or "photo.jpg". */
  sourceLabel: string;
  /**
   * Rotation of the *content* within the page frame (CW, always a
   * multiple of 90°), on top of the rotation a PDF page has of its own.
   * `0` means the content is drawn upright relative to
   * the frame.
   */
  rotation: Rotation;
  /**
   * Orientation of the page frame itself (portrait vs landscape). The
   * whole-page rotate button flips this and advances `rotation` so the
   * content visually rotates along with the frame.
   */
  orientation: Orientation;
  /**
   * Upright (rotation=0) thumbnail as a data URL, made by
   * `usePageThumbnails`. Empty until it is ready.
   */
  baseThumbnail: string;
  /** Thumbnail with rotation and edits. Used directly for display. */
  displayThumbnail: string;
  /** Pixel width `baseThumbnail` was made for (see `usePageThumbnails`). */
  thumbnailWidth: number;
  /** The page itself could not be drawn. */
  hasPreviewError?: boolean;
  /** What `displayThumbnail` shows; absent = the page as it was loaded. */
  baked?: { rotation: Rotation; annotations: PageAnnotation[] };
  /** Original content size (points for PDFs, px for images) at rotation 0. */
  width: number;
  height: number;
  /** Paper size in points, if the page has one: PDF pages and blank pages. */
  paper?: { width: number; height: number };
  /**
   * Uniform page margin in PDF points applied around the drawn content at
   * export time and previewed as CSS padding inside the card's frame. `0`
   * means the content fills the page edge-to-edge (classic Fit behavior).
   */
  margin: number;
  /**
   * Content edits (text / ink / whiteout) made in the fullscreen page
   * editor, stored in upright content space (see `src/lib/annotations.ts`).
   * Composited onto `displayThumbnail` and baked into the export as a
   * transparent overlay. Empty array = untouched page.
   */
  annotations: PageAnnotation[];
};

/** A line in the middle of the gap (`gap-4`) between two cards. */
const DROP_MARK_PLACE: Record<Edge, string> = {
  left: "inset-y-0 -left-2.5 w-1",
  right: "inset-y-0 -right-2.5 w-1",
  top: "inset-x-0 -top-2.5 h-1",
  bottom: "inset-x-0 -bottom-2.5 h-1",
};

type Props = {
  page: PageItem;
  /** 0-based position of the page in the current order (for the label). */
  displayIndex: number;
  /** Whether this card is part of the current multi-select. */
  isSelected: boolean;
  /** How many pages move along when this one is dragged. */
  groupSize: number;
  /**
   * True when at least one page is selected: an empty checkmark is shown
   * on every card so unselected pages are easy to toggle.
   */
  selectionMode: boolean;
  /**
   * Aspect ratio (width / height) of the export page frame for this
   * page, already oriented for portrait/landscape. The parent computes
   * this from the current paper size + the page's `orientation`.
   */
  frameAspectRatio: number;
  /**
   * Margin inset as a fraction of the frame's width (0..0.5). Computed
   * by the parent from `page.margin / framePointsWidth` so the preview
   * reflects the current paper size — a 10pt margin on A5 looks larger
   * than the same 10pt on A3.
   */
  marginFractionX: number;
  /** Margin inset as a fraction of the frame's height (0..0.5). */
  marginFractionY: number;
  /**
   * 1-based number to preview bottom-center inside the frame, or null.
   * Set when the "Add page numbers" export option is on, so the grid
   * shows where the stamped number will land.
   */
  pageNumberPreview: number | null;
  /** Where files dragged over the grid would be inserted, if next to this card. */
  dropEdge: Edge | null;
  /**
   * Fired on click on the card body (not on buttons). `shift` selects a
   * contiguous range from the anchor; a normal click toggles membership.
   */
  onSelect: (id: string, opts: { shift: boolean }) => void;
  /** Corner checkmark — toggles membership without starting a drag. */
  onToggleSelect: (id: string) => void;
  /**
   * Rotate the whole page (frame + content) 90° CCW. Flips orientation
   * and updates the content rotation so the visual result looks like
   * the entire card was tipped 90° to the left.
   */
  onRotatePage: (id: string) => void;
  /**
   * Rotate only the content inside the page frame 90° CCW. The frame's
   * orientation (portrait/landscape) is preserved; the content is
   * re-fit inside it.
   */
  onRotateContent: (id: string) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
  /** Open the fullscreen content editor (text / draw / whiteout) for this page. */
  onEdit: (id: string) => void;
};

/**
 * `memo` because the React Compiler can't cache the cards one by one: without
 * it every change to one page renders all of them.
 */
export const SortablePage = memo(function SortablePage({
  page,
  displayIndex,
  isSelected,
  groupSize,
  selectionMode,
  frameAspectRatio,
  marginFractionX,
  marginFractionY,
  pageNumberPreview,
  dropEdge,
  onSelect,
  onToggleSelect,
  onRotatePage,
  onRotateContent,
  onDuplicate,
  onDelete,
  onEdit,
}: Props) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
    isSorting,
    newIndex,
    active,
  } = useSortable({ id: page.id, data: { groupSize } });
  // While pages move out of the way, show the numbers they are about to get.
  // dnd-kit doesn't know them when several pages move together.
  const isGroupMove = (active?.data.current?.groupSize ?? 1) > 1;
  const hasNewPosition = isSorting && !isGroupMove && newIndex >= 0;
  const position = (hasNewPosition ? newIndex : displayIndex) + 1;
  const pageName = `page ${displayIndex + 1}`;

  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    zIndex: isDragging ? 10 : undefined,
  };

  // Click on the card body toggles selection (Shift+click = range from
  // anchor). Dragging is unaffected because dnd-kit only starts a drag
  // after `activationConstraint.distance` (5px) of movement.
  const handleClick = (e: MouseEvent<HTMLDivElement>) => {
    onSelect(page.id, { shift: e.shiftKey });
  };

  // Enter selects. Every other key goes to dnd-kit, which picks the page up
  // with Space, moves it with the arrow keys and drops it with Space. As long as
  // no page is picked up, left and right go to the page next to it: with Tab
  // all the buttons of a card are in between.
  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (step && !isSorting && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const all = [...document.querySelectorAll<HTMLElement>("[data-page-id]")];
      const next = all[all.indexOf(e.currentTarget) + step];
      if (!next) return;
      e.preventDefault();
      next.focus();
      return;
    }
    if (e.key === "Enter" && !isDragging) {
      e.preventDefault();
      onSelect(page.id, { shift: e.shiftKey });
    } else {
      listeners?.onKeyDown?.(e);
    }
  };

  const cardRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  // Safari does not focus a button that is clicked. The page gets the focus
  // then, because the keys for pages work only as long as it is on them.
  const keepFocusHere = () => {
    if (cardRef.current?.contains(document.activeElement)) return;
    bodyRef.current?.focus({ preventScroll: true });
  };
  useEffect(() => watchPageVisibility(cardRef.current!, page.id), [page.id]);

  return (
    <div
      ref={(element) => {
        cardRef.current = element;
        setNodeRef(element);
      }}
      style={style}
      onClickCapture={keepFocusHere}
      data-moving={isDragging || undefined}
      className={[
        "group relative rounded-xl bg-white dark:bg-neutral-900 border transition-shadow select-none",
        isDragging ? "shadow-2xl" : "shadow-sm hover:shadow-md",
        isSelected
          ? "border-blue-500 ring-2 ring-blue-400/40 dark:border-blue-400 dark:ring-blue-500/40"
          : "border-neutral-200 dark:border-neutral-800",
      ].join(" ")}
    >
      <div
        ref={bodyRef}
        {...attributes}
        {...listeners}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        aria-pressed={isSelected}
        data-page-id={page.id}
        className="cursor-grab active:cursor-grabbing p-3 rounded-xl [-webkit-touch-callout:none] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-600 dark:focus-visible:outline-blue-400"
        aria-label={`Page ${displayIndex + 1}, drag to reorder, click to toggle selection`}
        // The label replaces everything inside, so what matters is added here.
        aria-describedby={`${page.id}-state ${page.id}-source ${attributes["aria-describedby"]}`}
      >
        {/*
          The frame is the export page (A4/A3/A5 + orientation). Content
          fits inside it via object-contain so what you see is what gets
          exported.
        */}
        <div
          className="relative w-full bg-white dark:bg-neutral-100 rounded-md overflow-hidden border border-neutral-200 dark:border-neutral-700 shadow-inner"
          style={{ aspectRatio: `${frameAspectRatio}` }}
        >
          {/*
            Margin is previewed by insetting a wrapper div within the
            frame by the computed per-axis fraction (equal on all four
            sides after accounting for the frame's own aspect). The
            thumbnail fills the wrapper with `object-contain`, staying
            centered inside the smaller box so the preview matches the
            exported layout exactly: content shrinks, stays centered,
            and the margin is identical on every edge.

            Presses go to the frame: a browser drops a click when what was
            pressed is replaced, here the placeholder by the thumbnail.
          */}
          <div
            className="absolute pointer-events-none"
            style={{
              top: `${marginFractionY * 100}%`,
              bottom: `${marginFractionY * 100}%`,
              left: `${marginFractionX * 100}%`,
              right: `${marginFractionX * 100}%`,
            }}
          >
            {page.displayThumbnail ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={page.displayThumbnail}
                alt={`Preview of ${page.sourceLabel}`}
                draggable={false}
                decoding="async"
                className="h-full w-full object-contain"
              />
            ) : page.hasPreviewError ? (
              <p className="flex h-full items-center justify-center p-2 text-center text-xs text-neutral-600">
                This page can&apos;t be shown. It may be damaged.
              </p>
            ) : (
              <div className="h-full w-full bg-neutral-200 motion-safe:animate-pulse" />
            )}
          </div>
          {/* Export-option preview of the stamped page number. Sized for
              legibility rather than strict WYSIWYG (10pt on A4 would be
              unreadably small at thumbnail scale). The frame stays light
              in dark mode, so no dark: variant is needed. */}
          {pageNumberPreview != null && (
            <span
              data-testid="page-number-preview"
              aria-hidden
              className="absolute bottom-[2%] left-1/2 -translate-x-1/2 text-[9px] leading-none tabular-nums text-neutral-500"
            >
              {pageNumberPreview}
            </span>
          )}
        </div>
        <div className="mt-2 flex flex-col gap-0.5 text-xs text-neutral-500 dark:text-neutral-400">
          <div className="flex items-center justify-between">
            <span className="font-medium text-neutral-700 dark:text-neutral-200">
              {isDragging && isGroupMove
                ? `${groupSize} pages`
                : `Page ${position}`}
            </span>
            <span id={`${page.id}-state`} className="flex items-center gap-1.5">
              {page.annotations.length > 0 && (
                <span className="text-[11px] font-medium text-blue-600 dark:text-blue-400">
                  Edited
                </span>
              )}
              {page.rotation !== 0 && (
                <span className="tabular-nums">{page.rotation}°</span>
              )}
            </span>
          </div>
          <div
            id={`${page.id}-source`}
            className="truncate"
            title={page.sourceLabel}
          >
            {page.sourceLabel}
          </div>
        </div>
      </div>

      {/* Always visible: signing is what many people come for. */}
      <button
        type="button"
        onClick={() => onEdit(page.id)}
        aria-label={`Edit or sign ${pageName}`}
        className="mx-3 mb-3 h-8 pointer-coarse:h-11 w-[calc(100%-1.5rem)] rounded-md border border-neutral-200 dark:border-neutral-700 text-xs font-medium text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 inline-flex items-center justify-center gap-1.5"
        title="Add text, draw, sign or cover something on this page"
      >
        <PencilIcon />
        Edit or sign
      </button>

      {/*
        Hover / focus action buttons. Each one stops pointer + click
        propagation so it can't trigger a dnd-kit drag on the card body
        and can't fall through to the card's own `onClick` (which would
        flip the selection).

        Touch devices have no hover and narrow cards, so they don't get
        these. The selection banner offers the same.
      */}
      <div
        className={`absolute top-2 right-2 left-11 flex flex-wrap justify-end gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:hidden transition-opacity pointer-events-none [&>button]:pointer-events-auto ${isDragging ? "invisible" : ""}`}
      >
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRotatePage(page.id);
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className="h-8 w-8 rounded-md bg-white/95 dark:bg-neutral-800/95 border border-neutral-200 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-700 flex items-center justify-center shadow-sm"
          aria-label={`Rotate ${pageName}`}
          title="Rotate the whole page 90° left (flips orientation)"
        >
          <RotateLeftIcon />
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRotateContent(page.id);
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className="h-8 w-8 rounded-md bg-white/95 dark:bg-neutral-800/95 border border-neutral-200 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-700 flex items-center justify-center shadow-sm"
          aria-label={`Rotate content within ${pageName}`}
          title="Rotate only the content 90° left (page orientation preserved)"
        >
          <RotateContentIcon />
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onDuplicate(page.id);
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className="h-8 w-8 rounded-md bg-white/95 dark:bg-neutral-800/95 border border-neutral-200 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-700 flex items-center justify-center shadow-sm"
          aria-label={`Duplicate ${pageName}`}
          title="Duplicate this page"
        >
          <DuplicateIcon />
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onDelete(page.id);
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className="h-8 w-8 rounded-md bg-white/95 dark:bg-neutral-800/95 border border-neutral-200 dark:border-neutral-700 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 flex items-center justify-center shadow-sm"
          aria-label={`Delete ${pageName}`}
          title="Remove this page"
        >
          <TrashIcon />
        </button>
      </div>

      {/*
        Corner selection checkmark.
        - When selected: always shown, filled blue with a tick.
        - When unselected: shown on hover or when any page is selected
          (selection mode), as an empty circle.
      */}
      <SelectionCheckmark
        isSelected={isSelected}
        pageName={pageName}
        visible={isSelected || selectionMode}
        onToggle={() => onToggleSelect(page.id)}
      />
      {dropEdge && (
        <div
          aria-hidden
          data-testid="drop-mark"
          className={`pointer-events-none absolute rounded-full bg-blue-600 dark:bg-blue-400 forced-colors:bg-[Highlight] ${DROP_MARK_PLACE[dropEdge]}`}
        />
      )}
    </div>
  );
});

function SelectionCheckmark(props: {
  isSelected: boolean;
  pageName: string;
  /** Always-visible flag. Hover visibility is added via classes below. */
  visible: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        props.onToggle();
      }}
      onPointerDown={(e) => e.stopPropagation()}
      aria-label={`${props.isSelected ? "Deselect" : "Select"} ${props.pageName}`}
      aria-pressed={props.isSelected}
      // Enter on the page does the same, one stop less for Tab.
      tabIndex={-1}
      className={[
        // The invisible frame makes it large enough for a finger.
        "absolute top-2 left-2 h-6 w-6 pointer-coarse:before:absolute pointer-coarse:before:-inset-2.5 rounded-full border-2 flex items-center justify-center transition-opacity",
        props.isSelected
          ? "bg-blue-600 border-blue-600 text-white shadow"
          : "bg-white/95 dark:bg-neutral-800/95 border-neutral-500 dark:border-neutral-400 text-transparent hover:border-blue-500 hover:text-blue-500 shadow-sm",
        props.visible
          ? "opacity-100"
          : "opacity-0 group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100",
      ].join(" ")}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
        // The system's colours would make the transparent tick visible.
        className={props.isSelected ? "" : "forced-colors:hidden"}
      >
        <polyline points="20 6 9 17 4 12" />
      </svg>
    </button>
  );
}

function PencilIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
      <path d="m15 5 4 4" />
    </svg>
  );
}

function RotateLeftIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M3 12a9 9 0 1 0 3-6.7" />
      <polyline points="3 4 3 10 9 10" />
    </svg>
  );
}

/**
 * Rotate-content-within-page icon. A small rotated square nested inside
 * a page outline — visually conveys "rotate the thing inside the page,
 * not the page itself".
 */
function RotateContentIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="3" y="3" width="18" height="18" rx="2" />
      {/* Flip the arc+arrow so the curl matches anticlockwise content rotation (-90°). */}
      <g transform="translate(24 0) scale(-1 1)">
        <path d="M15.5 9.5a4 4 0 1 0 0 5" />
        <polyline points="15.5 7 15.5 9.5 13 9.5" />
      </g>
    </svg>
  );
}

function DuplicateIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
      <path d="M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2" />
    </svg>
  );
}
