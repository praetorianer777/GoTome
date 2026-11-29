import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useId, useState } from "react";
import { Field, FormError, fieldErrors, SubmitButton } from "@/components/form";
import { button, control, Loading, PageHeader } from "@/components/ui";
import { type MessageKey, t } from "@/i18n";
import { formatDateTime, formatCount } from "@/lib/format";
import {
	type Library,
	librariesQuery,
	membersQuery,
	useAddMember,
	useCreateLibrary,
	useDeleteLibrary,
	useRemoveMember,
	useUpdateLibrary,
} from "@/libraries/api";
import { searchStatusQuery } from "@/jobs/search-index";
import { OrganiseFiles } from "@/libraries/organise";
import { ScanStatus } from "@/libraries/scan";
import { usersQuery } from "@/users/api";

const ROLE_LABELS: Record<string, MessageKey> = {
	admin: "role.admin",
	editor: "role.editor",
	reader: "role.reader",
};

const selectClass =
	"rounded-md border border-slate-300 bg-white px-3 py-2 text-base text-slate-900 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100";
const quietButton =
	"rounded-md border border-slate-300 px-3 py-1 text-sm hover:bg-slate-100 disabled:opacity-60 dark:border-slate-600 dark:hover:bg-slate-800";

export function AdminLibraries() {
	const libraries = useQuery(librariesQuery);

	return (
		<div className="flex flex-col gap-8">
			<PageHeader
				title={t("libraries.title")}
				actions={
					<Link to="/admin/calibre" className={button()}>
						{t("calibre.link")}
					</Link>
				}
			/>

			<section
				aria-labelledby="existing-libraries"
				className="flex flex-col gap-3"
			>
				<h2 id="existing-libraries" className="text-lg font-medium">
					{t("libraries.existing")}
				</h2>
				{libraries.isPending && (
					<Loading />
				)}
				<FormError error={libraries.error} />
				{libraries.data?.length === 0 && (
					<p className="text-slate-600 dark:text-slate-400">
						{t("libraries.none")}
					</p>
				)}
				<ul className="flex flex-col gap-3">
					{libraries.data?.map((library) => (
						<LibraryRow key={library.id} library={library} />
					))}
				</ul>
			</section>

			<CreateLibrary />
		</div>
	);
}

function FulltextStatus({ library }: { library: Library }) {
	const status = useQuery(searchStatusQuery(library.id));
	if (!library.fulltext) {
		return (
			<p className="text-sm text-slate-600 dark:text-slate-400">
				{t("libraries.fulltext.off")}
			</p>
		);
	}
	if (!status.data) {
		return null;
	}
	return (
		<p className="text-sm text-slate-600 dark:text-slate-400">
			{t("libraries.fulltext.count", {
				indexed: formatCount(status.data.indexed, 0),
				files: formatCount(status.data.files, 0),
			})}
		</p>
	);
}

function LibraryRow({ library }: { library: Library }) {
	const update = useUpdateLibrary();
	const remove = useDeleteLibrary();
	const [name, setName] = useState(library.name);
	const [confirming, setConfirming] = useState(false);
	const errors = fieldErrors(update.error);
	const external = library.mode === "external";

	function rename(event: FormEvent) {
		event.preventDefault();
		if (name.trim() !== library.name) {
			update.mutate({ id: library.id, changes: { name } });
		}
	}

	return (
		<li
			aria-label={library.name}
			className="flex flex-col gap-3 rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-950"
		>
			<form onSubmit={rename} className="flex flex-wrap items-end gap-3">
				<div className="min-w-48 flex-1">
					<Field
						label={t("libraries.name")}
						value={name}
						onChange={(e) => setName(e.target.value)}
						error={errors.name}
					/>
				</div>
				<button
					type="submit"
					disabled={update.isPending || name.trim() === library.name}
					className={quietButton}
				>
					{t("libraries.rename")}
				</button>
			</form>

			<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
				<dt className="text-slate-500 dark:text-slate-400">
					{t("libraries.folder")}
				</dt>
				<dd className="break-all font-mono">{library.rootPath}</dd>
				<dt className="text-slate-500 dark:text-slate-400">
					{t("libraries.mode")}
				</dt>
				<dd>
					{t(external ? "libraries.mode.external" : "libraries.mode.managed")}
				</dd>
			</dl>

			<ScanStatus library={library} canScan />

			{library.unwritableSince && (
				<p
					role="status"
					className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200"
				>
					{t("libraries.unwritable", {
						when: formatDateTime(library.unwritableSince),
						reason: library.unwritableReason ?? "",
					})}
				</p>
			)}

			<FulltextStatus library={library} />

			<div className="flex flex-wrap items-center gap-x-6 gap-y-3 text-sm">
				<label className="flex items-center gap-2">
					<span>{t("libraries.visibility")}</span>
					<select
						value={library.visibility}
						disabled={update.isPending}
						onChange={(e) =>
							update.mutate({
								id: library.id,
								changes: { visibility: e.target.value },
							})
						}
						className={`${selectClass} py-1 text-sm`}
					>
						<option value="shared">{t("libraries.visibility.shared")}</option>
						<option value="private">{t("libraries.visibility.private")}</option>
					</select>
				</label>
				<label className="flex min-h-6 items-center gap-2">
					<input
						type="checkbox"
						checked={library.joinFormats}
						disabled={update.isPending}
						onChange={(e) =>
							update.mutate({
								id: library.id,
								changes: { joinFormats: e.target.checked },
							})
						}
					/>
					<span>{t("libraries.joinFormats")}</span>
				</label>
				<label className="flex min-h-6 items-center gap-2">
					<input
						type="checkbox"
						checked={library.watch}
						disabled={update.isPending}
						onChange={(e) =>
							update.mutate({
								id: library.id,
								changes: { watch: e.target.checked },
							})
						}
					/>
					<span>{t("libraries.watch")}</span>
				</label>
				<label className="flex min-h-6 min-w-0 items-center gap-2">
					<input
						type="checkbox"
						checked={library.fulltext}
						disabled={update.isPending}
						onChange={(e) =>
							update.mutate({
								id: library.id,
								changes: { fulltext: e.target.checked },
							})
						}
					/>
					<span>{t("libraries.fulltext")}</span>
				</label>
				{external && (
					<label className="flex min-h-6 items-center gap-2">
						<input
							type="checkbox"
							checked={library.writable}
							disabled={update.isPending}
							onChange={(e) =>
								update.mutate({
									id: library.id,
									changes: { writable: e.target.checked },
								})
							}
						/>
						<span>{t("libraries.writable")}</span>
					</label>
				)}
				{external && (
					<label className="flex min-h-6 items-center gap-2">
						<input
							type="checkbox"
							checked={library.uploadEnabled}
							disabled={update.isPending || !library.writable}
							onChange={(e) =>
								update.mutate({
									id: library.id,
									changes: { uploadEnabled: e.target.checked },
								})
							}
						/>
						<span>{t("libraries.upload")}</span>
					</label>
				)}
				<div className="ml-auto flex items-center gap-2">
					{confirming ? (
						<>
							<span>{t("libraries.delete.confirm")}</span>
							<button
								type="button"
								disabled={remove.isPending}
								onClick={() => remove.mutate(library.id)}
								className="rounded-md bg-red-700 px-3 py-1 text-sm font-medium text-white hover:bg-red-800 disabled:opacity-60"
							>
								{t("libraries.delete.yes")}
							</button>
							<button
								type="button"
								onClick={() => setConfirming(false)}
								className={quietButton}
							>
								{t("libraries.delete.no")}
							</button>
						</>
					) : (
						<button
							type="button"
							onClick={() => setConfirming(true)}
							className={quietButton}
						>
							{t("libraries.delete")}
						</button>
					)}
				</div>
			</div>
			{errors.uploadEnabled && (
				<p role="alert" className="text-sm text-red-700 dark:text-red-300">
					{errors.uploadEnabled}
				</p>
			)}
			{errors.writable && (
				<p role="alert" className="text-sm text-red-700 dark:text-red-300">
					{errors.writable}
				</p>
			)}
			{Object.keys(errors).length === 0 && (
				<FormError error={update.error ?? remove.error} />
			)}
			<OrganiseFiles library={library} />
			{library.visibility === "private" && <LibraryMembers library={library} />}
		</li>
	);
}

function LibraryMembers({ library }: { library: Library }) {
	const members = useQuery(membersQuery(library.id));
	const accounts = useQuery(usersQuery);
	const add = useAddMember(library.id);
	const remove = useRemoveMember(library.id);
	const [chosen, setChosen] = useState("");
	const heading = useId();
	const hint = useId();

	const memberIds = new Set(members.data?.map((m) => m.id));
	// Administrators see every library, so making one a member would change nothing.
	const candidates = (accounts.data ?? []).filter(
		(a) => a.role !== "admin" && !memberIds.has(a.id),
	);

	function submit(event: FormEvent) {
		event.preventDefault();
		if (chosen) {
			add.mutate(chosen, { onSuccess: () => setChosen("") });
		}
	}

	return (
		<section
			aria-labelledby={heading}
			aria-describedby={hint}
			className="flex flex-col gap-2 border-t border-slate-200 pt-3 text-sm dark:border-slate-800"
		>
			<h3 id={heading} className="font-medium">
				{t("libraries.members")}
			</h3>
			<p id={hint} className="text-slate-500 dark:text-slate-400">
				{t("libraries.members.hint")}
			</p>
			{members.isPending && <Loading rows={1} />}
			<FormError error={members.error ?? accounts.error} />
			{members.data?.length === 0 && <p>{t("libraries.members.none")}</p>}
			{members.data && members.data.length > 0 && (
				<ul className="flex flex-col gap-1">
					{members.data.map((member) => (
						<li key={member.id} className="flex items-center gap-3">
							<span className="font-medium">{member.username}</span>
							<span className="text-slate-500 dark:text-slate-400">
								{ROLE_LABELS[member.role]
									? t(ROLE_LABELS[member.role] as MessageKey)
									: member.role}
							</span>
							<button
								type="button"
								disabled={remove.isPending}
								onClick={() => remove.mutate(member.id)}
								aria-label={t("libraries.members.remove", {
									name: member.username,
								})}
								className={`${button()} ml-auto`}
							>
								{t("libraries.delete")}
							</button>
						</li>
					))}
				</ul>
			)}
			{accounts.data && members.data && candidates.length === 0 && (
				<p className="text-slate-500 dark:text-slate-400">
					{t("libraries.members.everyone")}
				</p>
			)}
			{candidates.length > 0 && members.data && (
				<form onSubmit={submit} className="flex flex-wrap items-center gap-2">
					<label className="flex min-w-0 max-w-full items-center gap-2">
						<span>{t("libraries.members.person")}</span>
						<select
							value={chosen}
							onChange={(e) => setChosen(e.target.value)}
							className={`${control} min-w-0`}
						>
							<option value="">{t("libraries.members.choose")}</option>
							{candidates.map((account) => (
								<option key={account.id} value={account.id}>
									{account.username}
								</option>
							))}
						</select>
					</label>
					<button
						type="submit"
						disabled={!chosen || add.isPending}
						className={button()}
					>
						{t("libraries.members.add")}
					</button>
				</form>
			)}
			<FormError error={add.error ?? remove.error} />
		</section>
	);
}

function CreateLibrary() {
	const create = useCreateLibrary();
	const modeHint = useId();
	const [name, setName] = useState("");
	const [mode, setMode] = useState<"managed" | "external">("managed");
	const [rootPath, setRootPath] = useState("");
	const [visibility, setVisibility] = useState<"shared" | "private">("shared");
	const errors = fieldErrors(create.error);

	function submit(event: FormEvent) {
		event.preventDefault();
		create.mutate(
			{
				name,
				mode,
				visibility,
				rootPath: mode === "external" ? rootPath : undefined,
			},
			{
				onSuccess: () => {
					setName("");
					setRootPath("");
				},
			},
		);
	}

	return (
		<section aria-labelledby="new-library" className="flex flex-col gap-3">
			<h2 id="new-library" className="text-lg font-medium">
				{t("libraries.new")}
			</h2>
			<form
				onSubmit={submit}
				className="flex max-w-xl flex-col gap-4"
				noValidate
			>
				<Field
					label={t("libraries.name")}
					value={name}
					onChange={(e) => setName(e.target.value)}
					error={errors.name}
					required
				/>
				{/* The hint describes the field rather than being part of its
				    name, or a screen reader would read it out as the label. */}
				<div className="flex flex-col gap-1">
					<label className="flex flex-col gap-1">
						<span className="text-sm font-medium">{t("libraries.mode")}</span>
						<select
							value={mode}
							onChange={(e) =>
								setMode(e.target.value as "managed" | "external")
							}
							aria-describedby={modeHint}
							className={selectClass}
						>
							<option value="managed">{t("libraries.mode.managed")}</option>
							<option value="external">{t("libraries.mode.external")}</option>
						</select>
					</label>
					<p
						id={modeHint}
						className="text-sm text-slate-500 dark:text-slate-400"
					>
						{t(
							mode === "managed"
								? "libraries.mode.managed.hint"
								: "libraries.mode.external.hint",
						)}
					</p>
				</div>
				{mode === "external" && (
					<Field
						label={t("libraries.folder")}
						value={rootPath}
						onChange={(e) => setRootPath(e.target.value)}
						error={errors.rootPath}
						hint={t("libraries.folder.hint")}
						spellCheck={false}
						autoCapitalize="none"
						required
					/>
				)}
				<label className="flex flex-col gap-1">
					<span className="text-sm font-medium">
						{t("libraries.visibility")}
					</span>
					<select
						value={visibility}
						onChange={(e) =>
							setVisibility(e.target.value as "shared" | "private")
						}
						className={selectClass}
					>
						<option value="shared">{t("libraries.visibility.shared")}</option>
						<option value="private">{t("libraries.visibility.private")}</option>
					</select>
				</label>
				{Object.keys(errors).length === 0 && <FormError error={create.error} />}
				<div>
					<SubmitButton pending={create.isPending}>
						{t("libraries.create")}
					</SubmitButton>
				</div>
			</form>
		</section>
	);
}
