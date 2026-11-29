import { EmbeddingPanel } from "@/jobs/embedding";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { FormError } from "@/components/form";
import { PageHeader, Loading } from "@/components/ui";
import { type MessageKey, t } from "@/i18n";
import { formatDateTime } from "@/lib/format";
import {
	type Job,
	type JobGroup,
	jobIsActive,
	jobsQuery,
	useCancelJob,
	useRetryJob,
} from "@/jobs/api";
import { SearchIndexPanel } from "@/jobs/search-controls";

const GROUPS: { value: JobGroup | undefined; label: MessageKey }[] = [
	{ value: undefined, label: "jobs.filter.all" },
	{ value: "running", label: "jobs.filter.running" },
	{ value: "waiting", label: "jobs.filter.waiting" },
	{ value: "failed", label: "jobs.filter.failed" },
	{ value: "done", label: "jobs.filter.done" },
];

const STATES: Record<string, MessageKey> = {
	available: "jobs.state.waiting",
	pending: "jobs.state.waiting",
	scheduled: "jobs.state.scheduled",
	retryable: "jobs.state.retrying",
	running: "jobs.state.running",
	completed: "jobs.state.done",
	cancelled: "jobs.state.cancelled",
	discarded: "jobs.state.failed",
};

const PLAIN_KINDS: Record<string, MessageKey> = {
	"bulk.change": "jobs.kind.bulk",
	"calibre.import": "jobs.kind.calibreImport",
	"curation.auto_cleanup": "jobs.kind.autoCleanup",
	"curation.auto_matches": "jobs.kind.autoMatches",
	"curation.daily": "jobs.kind.curationDaily",
	"curation.undo_run": "jobs.kind.undoRun",
	"deliveries.sync_sources": "jobs.kind.syncSources",
	"devicecopy.make": "jobs.kind.deviceCopyMake",
	"devicecopy.trim": "jobs.kind.deviceCopyTrim",
	"duplicates.daily": "jobs.kind.duplicatesDaily",
	"duplicates.run": "jobs.kind.duplicatesRun",
	"enrich.text_isbn_lookups": "jobs.kind.textIsbn",
	"genres.adapt": "jobs.kind.genresAdapt",
	"genres.suggest_books": "jobs.kind.genresSuggest",
	"ingest.join_formats": "jobs.kind.joinFormats",
	"ingest.join_placeholders": "jobs.kind.joinPlaceholders",
	"ingest.organise_files": "jobs.kind.organise",
	"kosync.hash_files": "jobs.kind.kosyncHash",
	"metadata.auto_learn": "jobs.kind.autoLearn",
	"metadata.match_run": "jobs.kind.matchRun",
	"readimport.run": "jobs.kind.readImport",
	"recommendations.discover": "jobs.kind.discover",
	"releases.fetch_feeds": "jobs.kind.fetchFeeds",
	"releases.poll": "jobs.kind.pollReleases",
	"similar.remove_models": "jobs.kind.removeModels",
	"updates.check": "jobs.kind.updatesCheck",
	"webhooks.deliver": "jobs.kind.webhookDeliver",
	"webhooks.trim": "jobs.kind.webhookTrim",
};

/** What a job does, in words. */
function describe(job: Job): string {
	switch (job.kind) {
		case "ingest.scan_library":
			return t("jobs.kind.scan", {
				library: job.libraryName || t("jobs.goneLibrary"),
			});
		case "ingest.extract_file":
			return t("jobs.kind.read", { file: job.filePath || t("jobs.goneFile") });
		case "ingest.purge_trash":
			return t("jobs.kind.purgeTrash");
		case "ingest.measure_files":
			return t("jobs.kind.measure");
		case "ingest.chunk_file":
			return t("jobs.kind.chunk", { file: job.filePath || t("jobs.goneFile") });
		case "search.rebuild_index":
			return t("jobs.kind.rebuildIndex");
		case "fulltext.apply_outbox":
			return t("jobs.kind.applyIndex");
		case "ingest.index_files":
			return t("jobs.kind.indexFiles");
		case "ingest.count_words":
			return t("jobs.kind.countWords");
		case "similar.embed_books":
			return t("jobs.kind.embed");
		case "passages.embed":
			return t("jobs.kind.embedPassages");
		case "dedupe.sign_file":
			return t("jobs.kind.sign", { file: job.filePath || t("jobs.goneFile") });
		case "dedupe.check_book":
			return t("jobs.kind.duplicates", { book: job.bookTitle || t("jobs.goneBook") });
		case "ingest.write_metadata":
			return t("jobs.kind.write", { file: job.filePath || t("jobs.goneFile") });
		case "enrich.match_book":
			return t("jobs.kind.match", { book: job.bookTitle || t("jobs.goneBook") });
		case "ingest.scan_all_libraries":
			return t("jobs.kind.scanAll");
		case "auth.sweep_sessions":
			return t("jobs.kind.sweep");
		case "notify.flush_events":
			return t("jobs.kind.notify");
	}
	const plain = PLAIN_KINDS[job.kind];
	return plain ? t(plain) : job.kind;
}

export function Jobs() {
	const [group, setGroup] = useState<JobGroup>();
	const jobs = useQuery(jobsQuery(group));
	const retry = useRetryJob();
	const cancel = useCancelJob();

	return (
		<div className="flex flex-col gap-6">
			<PageHeader title={t("jobs.title")} intro={t("jobs.intro")} />
			<SearchIndexPanel />
			<EmbeddingPanel />
			<fieldset className="flex flex-wrap items-center gap-2 text-sm">
				<legend className="sr-only">{t("jobs.filter")}</legend>
				{GROUPS.map((g) => (
					<button
						key={g.label}
						type="button"
						aria-pressed={group === g.value}
						onClick={() => setGroup(g.value)}
						className="rounded-md border border-slate-300 px-3 py-1 hover:bg-slate-100 aria-pressed:border-brand-strong aria-pressed:bg-brand-strong aria-pressed:text-white dark:border-slate-600 dark:hover:bg-slate-800 dark:aria-pressed:border-brand dark:aria-pressed:bg-brand dark:aria-pressed:text-ink"
					>
						{t(g.label)}
					</button>
				))}
			</fieldset>
			<FormError error={jobs.error ?? retry.error ?? cancel.error} />
			{jobs.isPending && <Loading />}
			{jobs.data?.length === 0 && (
				<p className="text-slate-600 dark:text-slate-400">{t("jobs.none")}</p>
			)}
			{jobs.data && jobs.data.length > 0 && (
				<ul
					aria-label={t("jobs.list")}
					className="flex flex-col divide-y divide-slate-200 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800"
				>
					{jobs.data.map((job) => (
						<li
							key={job.id}
							aria-label={describe(job)}
							className="flex flex-col gap-1 px-4 py-3 text-sm"
						>
							<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
								<span className="min-w-40 flex-1 break-all font-medium">
									{job.bookId ? (
										<Link
											to="/books/$bookId"
											params={{ bookId: job.bookId }}
											className="inline-flex min-h-6 items-center hover:underline"
										>
											{describe(job)}
										</Link>
									) : (
										describe(job)
									)}
								</span>
								<span
									className={
										job.state === "discarded" || job.state === "cancelled"
											? "text-red-700 dark:text-red-400"
											: "text-slate-600 dark:text-slate-400"
									}
								>
									{t(STATES[job.state] ?? "jobs.state.waiting")}
								</span>
								<span className="text-slate-500">
									{t("jobs.attempts", {
										attempt: job.attempt,
										max: job.maxAttempts,
									})}
								</span>
								<span className="text-slate-500 tabular-nums">
									{formatDateTime(
										job.finalizedAt ?? job.attemptedAt ?? job.createdAt,
										"short",
									)}
								</span>
								{jobIsActive(job) ? (
									<button
										type="button"
										disabled={cancel.isPending}
										onClick={() => cancel.mutate(job.id)}
										aria-label={t("jobs.cancelNamed", { job: describe(job) })}
										className="rounded-md border border-slate-300 px-3 py-1 hover:bg-slate-100 disabled:opacity-60 dark:border-slate-600 dark:hover:bg-slate-800"
									>
										{t("jobs.cancel")}
									</button>
								) : (
									<button
										type="button"
										disabled={retry.isPending}
										onClick={() => retry.mutate(job.id)}
										aria-label={t("jobs.retryNamed", { job: describe(job) })}
										className="rounded-md border border-slate-300 px-3 py-1 hover:bg-slate-100 disabled:opacity-60 dark:border-slate-600 dark:hover:bg-slate-800"
									>
										{t("jobs.retry")}
									</button>
								)}
							</div>
							{job.lastError && (
								<p className="break-all text-red-700 dark:text-red-400">
									{job.lastError}
								</p>
							)}
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
