import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type MutableRefObject, useEffect, useRef, useState } from "react";
import { BookPanelLayout } from "@/books/book-panel";
import { Cover } from "@/books/cover";
import {
	type ReviewBook,
	candidateCoverUrl,
	reviewQuery,
	useAcceptMatch,
	useRejectMatch,
} from "@/books/edit";
import { KeyHelp } from "@/components/dialog";
import { FormError } from "@/components/form";
import { AutoMatches } from "@/curation/auto-matches";
import { EmptyState, Loading, PageHeader, button, card } from "@/components/ui";
import { t } from "@/i18n";
import { type KeyBinding, dialogOpen, useKeys } from "@/lib/keys";
import { Compare } from "@/routes/book-find";

/** What the keys do to the book under review, set by the one shown. */
interface Actions {
	pick: (index: number) => void;
	take: () => void;
	reject: () => void;
}

const idle: Actions = { pick: () => {}, take: () => {}, reject: () => {} };

export function Review({
	book: open,
	onBook,
}: {
	/** The book open beside the list, as the address has it. */
	book?: string;
	onBook: (id: string | undefined, replace?: boolean) => void;
}) {
	const review = useQuery(reviewQuery);
	const [at, setAt] = useState(0);
	const [help, setHelp] = useState(false);
	const books = review.data?.books ?? [];
	// The list shrinks as books are settled; the place in it stays.
	const index = Math.min(at, Math.max(books.length - 1, 0));
	const current = books[index];

	const opened = useRef({ open, onBook });
	opened.current = { open, onBook };
	const currentId = current?.book.id;
	useEffect(() => {
		const now = opened.current;
		if (now.open && currentId && now.open !== currentId) {
			now.onBook(currentId, true);
		}
	}, [currentId]);

	const move = (step: number) =>
		setAt(Math.min(Math.max(index + step, 0), Math.max(books.length - 1, 0)));
	const actions = useRef<Actions>(idle);
	// The look inside a book is a dialog of its own that counts no modal.
	const quiet = (run: (e: KeyboardEvent) => void) => (e: KeyboardEvent) => {
		if (!dialogOpen()) run(e);
	};
	const picks = Array.from(
		{ length: Math.min(current?.matches.length ?? 0, 9) },
		(_, i) => String(i + 1),
	);
	const bindings: KeyBinding[] = current
		? [
				{
					keys: ["a"],
					label: "review.key.take",
					run: quiet(() => actions.current.take()),
				},
				{
					keys: ["r"],
					label: "review.key.reject",
					run: quiet(() => actions.current.reject()),
				},
				...(picks.length > 1
					? [
							{
								keys: picks,
								label: "review.key.pick" as const,
								run: quiet((e: KeyboardEvent) =>
									actions.current.pick(Number(e.key) - 1),
								),
							},
						]
					: []),
				{
					keys: ["j", "ArrowDown"],
					label: "review.key.next",
					run: quiet(() => move(1)),
				},
				{
					keys: ["k", "ArrowUp"],
					label: "review.key.previous",
					run: quiet(() => move(-1)),
				},
				{ keys: ["?"], label: "keys.help", run: () => setHelp(true) },
			]
		: [];
	useKeys(bindings);

	return (
		<BookPanelLayout bookId={open} onClose={() => onBook(undefined, true)}>
			<div className="flex flex-col gap-8">
				<PageHeader
					title={t("review.title")}
					count={
						review.data && books.length > 0
							? t("review.waiting", { count: review.data.total })
							: undefined
					}
					intro={t("review.intro")}
				/>
				{review.isPending && <Loading />}
				<FormError error={review.error} />
				{review.data && books.length === 0 && (
					<EmptyState title={t("review.none")}>
						{t("review.noneHint")}
					</EmptyState>
				)}
				{current && (
					<div className="flex flex-col gap-3">
						<nav
							aria-label={t("review.queue")}
							className="flex flex-wrap items-center gap-2"
						>
							<button
								type="button"
								className={button()}
								disabled={index === 0}
								onClick={() => move(-1)}
							>
								<span aria-hidden="true">←</span>
								{t("review.previous")}
							</button>
							<span className="px-2 text-sm text-slate-600 tabular-nums dark:text-slate-400">
								{t("review.position", {
									number: index + 1,
									count: books.length,
								})}
							</span>
							<button
								type="button"
								className={button()}
								disabled={index >= books.length - 1}
								onClick={() => move(1)}
							>
								{t("review.next")}
								<span aria-hidden="true">→</span>
							</button>
							<button
								type="button"
								className={`${button()} ml-auto`}
								onClick={() => setHelp(true)}
							>
								{t("keys.button")}
							</button>
						</nav>
						<Waiting
							key={current.book.id}
							item={current}
							actions={actions}
							onOpen={() => onBook(current.book.id)}
						/>
					</div>
				)}
				<AutoMatches onOpen={(id) => onBook(id)} />
			</div>
			{help && <KeyHelp bindings={bindings} onClose={() => setHelp(false)} />}
		</BookPanelLayout>
	);
}

function Waiting({
	item,
	actions,
	onOpen,
}: {
	item: ReviewBook;
	actions: MutableRefObject<Actions>;
	onOpen: () => void;
}) {
	const { book, matches } = item;
	const [picked, setPicked] = useState(0);
	const accept = useAcceptMatch(book.id);
	const reject = useRejectMatch(book.id);
	const match = matches[Math.min(picked, matches.length - 1)];
	const take = useRef(() => {});

	actions.current = {
		pick: (i) => i < matches.length && setPicked(i),
		take: () => take.current(),
		reject: () => match && !reject.isPending && reject.mutate(match.matchId),
	};

	if (!match) {
		return null;
	}
	const authors = book.contributors.map((c) => c.name).join(", ");
	const about = [book.published?.slice(0, 4), book.publisher]
		.filter(Boolean)
		.join(" · ");
	return (
		<article className={`${card} flex flex-col gap-6 p-4 sm:p-6`}>
			<header className="flex gap-4">
				<div className="w-20 shrink-0 sm:w-24">
					<Cover book={book} size="small" />
				</div>
				<div className="flex min-w-0 flex-col gap-1">
					<h2 className="font-serif text-lg font-semibold">
						<button
							type="button"
							onClick={onOpen}
							className="inline-flex min-h-6 items-center text-left hover:underline"
						>
							{book.title}
						</button>
					</h2>
					{authors && <p>{authors}</p>}
					{about && (
						<p className="text-sm text-slate-600 dark:text-slate-400">
							{about}
						</p>
					)}
				</div>
			</header>
			<fieldset className="flex flex-col gap-3">
				<legend className="mb-3 text-sm font-medium">
					{t("review.matches")}
				</legend>
				<div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
					{matches.map((m, i) => (
						<MatchChoice
							key={m.matchId}
							match={m}
							number={i + 1}
							chosen={m === match}
							onChoose={() => setPicked(i)}
						/>
					))}
				</div>
			</fieldset>
			<Compare
				key={match.matchId}
				book={book}
				candidate={match}
				busy={accept.isPending || reject.isPending}
				error={accept.error ?? reject.error}
				onTake={(body) => accept.mutate({ matchId: match.matchId, body })}
				submitRef={take}
			>
				<button
					type="button"
					className={button("secondary", "md")}
					disabled={reject.isPending}
					onClick={() => reject.mutate(match.matchId)}
				>
					{t("review.reject")}
				</button>
				<Link
					to="/books/$bookId/find"
					params={{ bookId: book.id }}
					className={button("secondary", "md")}
				>
					{t("review.searchAgain")}
				</Link>
			</Compare>
		</article>
	);
}

function MatchChoice({
	match,
	number,
	chosen,
	onChoose,
}: {
	match: ReviewBook["matches"][number];
	number: number;
	chosen: boolean;
	onChoose: () => void;
}) {
	const percent = Math.round(match.score * 100);
	return (
		<button
			type="button"
			aria-pressed={chosen}
			onClick={onChoose}
			className="flex items-start gap-3 rounded-lg border border-slate-300 p-3 text-left text-sm hover:bg-slate-100 aria-pressed:border-brand-strong aria-pressed:bg-sky-50 aria-pressed:ring-1 aria-pressed:ring-brand-strong dark:border-slate-600 dark:hover:bg-slate-800 dark:aria-pressed:border-brand dark:aria-pressed:bg-slate-800 dark:aria-pressed:ring-brand"
		>
			<div className="w-10 shrink-0">
				{match.coverToken ? (
					<img
						src={candidateCoverUrl(match.coverToken)}
						alt=""
						className="aspect-[2/3] w-full rounded-sm object-cover shadow-book"
					/>
				) : (
					<div
						aria-hidden="true"
						className="aspect-[2/3] w-full rounded-sm bg-slate-200 dark:bg-slate-700"
					/>
				)}
			</div>
			<span className="flex min-w-0 flex-1 flex-col gap-1">
				<span className="font-medium">
					{number}. {match.title}
				</span>
				<span className="text-slate-600 dark:text-slate-400">
					{[match.contributors.map((c) => c.name).join(", "), match.published]
						.filter(Boolean)
						.join(" · ")}
				</span>
				<span className="text-xs text-slate-600 dark:text-slate-400">
					{match.provider}
				</span>
				<span className="flex items-center gap-2 text-xs">
					<span
						aria-hidden="true"
						className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700"
					>
						<span
							className="block h-full rounded-full bg-brand-strong dark:bg-brand"
							style={{ width: `${percent}%` }}
						/>
					</span>
					<span className="tabular-nums">{t("find.match", { percent })}</span>
				</span>
			</span>
		</button>
	);
}
