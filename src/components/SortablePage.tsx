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
  type CSSProperties,
  type MouseEvent,
  type KeyboardEvent,
} from "react";

import type { PageAnnotation } from "@/lib/annotations";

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
   * multiple of 90°). Combined with the source page's /Rotate for PDFs
   * during export. `0` means the content is drawn upright relative to
   * the frame.
   */
  rotation: Rotation;
  /**
   * Orientation of the page frame itself (portrait vs landscape). The
   * whole-page rotate button flips this and advances `rotation` so the
   * content visually rotates along with the frame.
   */
  orientation: Orientation;
  /** Upright (rotation=0) thumbnail as a data URL. Re-baked when preview zoom changes. */
  baseThumbnail: string;
  /** Thumbnail already rotated to match `rotation`. Used directly for display. */
  displayThumbnail: string;
  /** Original content size (points for PDFs, px for images) at rotation 0. */
  width: number;
  height: number;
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

type Props = {
  page: PageItem;
  /** 0-based position of the page in the current order (for the label). */
  displayIndex: number;
  /** Whether this card is part of the current multi-select. */
  isSelected: boolean;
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

export function SortablePage({
  page,
  displayIndex,
  isSelected,
  selectionMode,
  frameAspectRatio,
  marginFractionX,
  marginFractionY,
  pageNumberPreview,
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
  } = useSortable({ id: page.id });

  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : 1,
  };

  // Click on the card body toggles selection (Shift+click = range from
  // anchor). Dragging is unaffected because dnd-kit only starts a drag
  // after `activationConstraint.distance` (5px) of movement.
  const handleClick = (e: MouseEvent<HTMLDivElement>) => {
    onSelect(page.id, { shift: e.shiftKey });
  };

  // Keyboard support for selection — Enter or Space on the focused card
  // mirrors a plain click. dnd-kit also listens for these on its own handle
  // to start keyboard reordering, but it doesn't stopPropagation so we can
  // still piggy-back on the event for selection without breaking drag.
  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      onSelect(page.id, { shift: e.shiftKey });
    }
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={[
        "group relative rounded-xl bg-white dark:bg-neutral-900 border shadow-sm hover:shadow-md transition-shadow select-none",
        isSelected
          ? "border-blue-500 ring-2 ring-blue-400/40 dark:border-blue-400 dark:ring-blue-500/40"
          : "border-neutral-200 dark:border-neutral-800",
      ].join(" ")}
      aria-selected={isSelected}
    >
      <div
        {...attributes}
        {...listeners}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        className="cursor-grab active:cursor-grabbing p-3"
        aria-label={`Page ${displayIndex + 1}, drag to reorder, click to toggle selection`}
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
          */}
          <div
            className="absolute"
            style={{
              top: `${marginFractionY * 100}%`,
              bottom: `${marginFractionY * 100}%`,
              left: `${marginFractionX * 100}%`,
              right: `${marginFractionX * 100}%`,
            }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={page.displayThumbnail}
              alt={`Preview of ${page.sourceLabel}`}
              draggable={false}
              className="h-full w-full object-contain"
            />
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
              Page {displayIndex + 1}
            </span>
            <span className="flex items-center gap-1.5">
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
          <div className="truncate" title={page.sourceLabel}>
            {page.sourceLabel}
          </div>
        </div>
      </div>

      {/*
        Hover / focus action buttons. Each one stops pointer + click
        propagation so it can't trigger a dnd-kit drag on the card body
        and can't fall through to the card's own `onClick` (which would
        flip the selection).

        Touch devices have no hover, so coarse pointers always show the
        edit pencil (`pointer-coarse:opacity-100` on the row) but hide the
        other per-card buttons (`pointer-coarse:hidden`) — five icons
        don't fit a narrow mobile card, and rotate / duplicate / delete
        all have selection-banner equivalents. The pencil is the only
        action without one.
      */}
      <div className="absolute top-2 right-2 left-11 flex flex-wrap justify-end gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100 transition-opacity pointer-events-none [&>button]:pointer-events-auto">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onEdit(page.id);
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className="h-8 w-8 rounded-md bg-white/95 dark:bg-neutral-800/95 border border-neutral-200 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-700 flex items-center justify-center shadow-sm"
          aria-label="Edit page content"
          title="Edit this page — add text, draw or sign, whiteout"
        >
          <PencilIcon />
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRotatePage(page.id);
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className="h-8 w-8 rounded-md bg-white/95 dark:bg-neutral-800/95 border border-neutral-200 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-700 flex items-center justify-center shadow-sm pointer-coarse:hidden"
          aria-label="Rotate page"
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
          className="h-8 w-8 rounded-md bg-white/95 dark:bg-neutral-800/95 border border-neutral-200 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-700 flex items-center justify-center shadow-sm pointer-coarse:hidden"
          aria-label="Rotate content within page"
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
          className="h-8 w-8 rounded-md bg-white/95 dark:bg-neutral-800/95 border border-neutral-200 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-700 flex items-center justify-center shadow-sm pointer-coarse:hidden"
          aria-label="Duplicate page"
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
          className="h-8 w-8 rounded-md bg-white/95 dark:bg-neutral-800/95 border border-neutral-200 dark:border-neutral-700 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 flex items-center justify-center shadow-sm pointer-coarse:hidden"
          aria-label="Delete page"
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
        visible={isSelected || selectionMode}
        onToggle={() => onToggleSelect(page.id)}
      />
    </div>
  );
}

function SelectionCheckmark(props: {
  isSelected: boolean;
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
      aria-label={props.isSelected ? "Deselect page" : "Select page"}
      aria-pressed={props.isSelected}
      className={[
        "absolute top-2 left-2 h-6 w-6 rounded-full flex items-center justify-center transition-opacity",
        props.isSelected
          ? "bg-blue-600 text-white shadow"
          : "bg-white/95 dark:bg-neutral-800/95 border border-neutral-300 dark:border-neutral-600 text-transparent hover:border-blue-500 hover:text-blue-500 shadow-sm",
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
