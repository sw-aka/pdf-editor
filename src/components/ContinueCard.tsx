import type { ChangeList } from "@/lib/change-list";

const BUTTON =
  "px-4 h-9 pointer-coarse:h-11 rounded-md text-sm font-medium inline-flex items-center";
const PRIMARY = `${BUTTON} bg-blue-600 text-white hover:bg-blue-700`;
const SECONDARY = `${BUTTON} border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800`;

/** Said when none of the chosen files belongs to the remembered changes. */
export const notTheseFiles = (names: string[]) =>
  names.length === 1
    ? `${names[0]} is not one of these files:`
    : `${names.join(", ")} are not among these files:`;

const pageCount = (n: number) => (n === 1 ? "" : ` (${n} pages)`);

/**
 * Shown above the drop zone after the browser closed the tab in the background:
 * offers to apply the remembered changes to the same files.
 */
export function ContinueCard(props: {
  list: ChangeList;
  /** Names of files that were not among the chosen ones, once some were. */
  missing: string[];
  /** Names of the chosen files, if all of them belong to another document. */
  others: string[];
  onOpenOthers: () => void;
  onChooseFiles: () => void;
  /** Go on with the files that are there. */
  onContinue: () => void;
  onDelete: () => void;
}) {
  const { files } = props.list;
  const isPartial = props.missing.length > 0;
  const { others } = props;
  return (
    <section
      role="region"
      aria-labelledby="continue-title"
      className="rounded-2xl border border-blue-200 dark:border-blue-900 bg-blue-50 dark:bg-blue-950/30 p-5 sm:p-6 flex flex-col gap-3 text-sm text-neutral-800 dark:text-neutral-200"
    >
      <h2 id="continue-title" className="text-base font-semibold">
        Continue where you left off?
      </h2>
      {isPartial ? (
        <p className="[overflow-wrap:anywhere]">Still missing: {props.missing.join(", ")}</p>
      ) : (
        <>
          {others.length > 0 ? (
            <p className="[overflow-wrap:anywhere]">{notTheseFiles(others)}</p>
          ) : (
            <p>
              Your browser closed this document in the background. Your changes are
              still here
              {files.length > 0 &&
                ", but the files are not, because this app never stores them. Choose the same files again:"}
              {files.length === 0 && "."}
            </p>
          )}
          <ul className="list-disc pl-5 [overflow-wrap:anywhere]">
            {files.map((file, i) => (
              <li key={i}>
                {file.name}
                {pageCount(file.pageCount)}
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="flex flex-wrap gap-2 pt-1">
        {files.length > 0 && (
          <button
            type="button"
            onClick={props.onChooseFiles}
            // The card was away while the files were read, and the focus with it.
            autoFocus={isPartial || others.length > 0}
            className={PRIMARY}
          >
            {!isPartial && "Choose files"}
            {isPartial && (props.missing.length === 1 ? "Choose it" : "Choose them")}
          </button>
        )}
        {files.length === 0 && (
          <button type="button" onClick={props.onContinue} className={PRIMARY}>
            Continue
          </button>
        )}
        {isPartial && (
          <button type="button" onClick={props.onContinue} className={SECONDARY}>
            Continue without {props.missing.length === 1 ? "it" : "them"}
          </button>
        )}
        {others.length > 0 ? (
          <button type="button" onClick={props.onOpenOthers} className={SECONDARY}>
            Open the other {others.length === 1 ? "file" : "files"} and delete my changes
          </button>
        ) : (
          <button type="button" onClick={props.onDelete} className={SECONDARY}>
            Delete my changes
          </button>
        )}
      </div>
    </section>
  );
}
