import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { leave } from "@/auth/sso";
import type { BookDetail } from "@/books/api";
import type { DiscoverItem, DiscoverList } from "@/discover/api";
import { setLocale } from "@/i18n";
import type { Job } from "@/jobs/api";
import { FakeServer, renderApp } from "@/test/fake-server";

// PDF.js needs a canvas and a worker, which the test browser has not; the
// reader's tests see a document of ten pages instead.
vi.mock("@/reader/pdf", () => ({
	openPdf: async () => ({
		pages: 10,
		pageWidth: async () => 600,
		outline: async () => [
			{ id: "0", title: "Chapter One", page: 1, items: [] },
			{
				id: "1",
				title: "Chapter Two",
				page: 6,
				items: [{ id: "1.0", title: "Nowhere", items: [] }],
			},
		],
		// Page 8 holds the passage the full-text search's tests open.
		text: async (page: number) =>
			page === 8 ? "a white ledger and a whale" : "a white page",
		render: () => ({ done: Promise.resolve(), cancel: () => {} }),
		close: () => {},
	}),
}));

// foliate-js lays pages out, which the test browser does not; the reader's
// tests see a book of three chapters that moves a tenth on with each page.
const ebook = vi.hoisted(() => ({
	opened: [] as { name: string; start?: string }[],
	looks: [] as unknown[],
	finds: [] as { word: string; passage: string }[],
	marked: [] as (string | null)[],
	drawn: [] as { cfi: string; color: string }[],
	cleared: 0,
	/** Whether the open reader has asked to hear of selections. */
	listening: false,
	/** Selects text in the open book, as the person would. */
	select: (_selection: { cfi: string; text: string; fraction?: number; chapter?: string } | undefined) => {},
	/** Taps a highlight in the open book. */
	tap: (_cfi: string) => {},
}));

// The browser's voices: speaking a sentence ends it at once, and what was
// spoken is kept for the test to see.
const spoken = vi.hoisted(() => ({
	said: [] as { text: string; voice?: string; rate: number }[],
	cancelled: 0,
}));
function installSpeech(voices: { name: string; voiceURI: string; lang: string }[]) {
	class Utterance {
		voice: { voiceURI: string } | null = null;
		rate = 1;
		lang = "";
		onend: (() => void) | null = null;
		onerror: (() => void) | null = null;
		constructor(public text: string) {}
	}
	vi.stubGlobal("SpeechSynthesisUtterance", Utterance);
	vi.stubGlobal("speechSynthesis", {
		getVoices: () =>
			voices.map((v) => ({ ...v, default: false, localService: true })),
		addEventListener: () => {},
		removeEventListener: () => {},
		cancel: () => {
			spoken.cancelled++;
		},
		speak: (u: Utterance) => {
			spoken.said.push({ text: u.text, voice: u.voice?.voiceURI, rate: u.rate });
			setTimeout(() => u.onend?.(), 0);
		},
	});
}
vi.mock("@/reader/ebook", () => ({
	openEbook: async (
		_into: HTMLElement,
		file: File,
		options: {
			start?: string;
			look: unknown;
			onPlace: (p: {
				cfi: string;
				fraction: number;
				chapter?: string;
				atEnd: boolean;
			}) => void;
		},
	) => {
		ebook.opened.push({ name: file.name, start: options.start });
		ebook.looks.push(options.look);
		let at = options.start
			? Number(/\/(\d+)\)$/.exec(options.start)?.[1] ?? 0)
			: 0;
		const chapter = () =>
			["One", "Two", "Three"][Math.min(Math.floor(at / 4), 2)];
		const listeners = new Set<() => void>();
		const place = () => {
			for (const listener of listeners) listener();
			options.onPlace({
				cfi: `epubcfi(/6/${at})`,
				fraction: at / 10,
				chapter: chapter(),
				atEnd: at >= 10,
			});
		};
		const turn = async (step: number) => {
			at = Math.min(Math.max(at + step, 0), 10);
			place();
		};
		place();
		return {
			toc: [
				{ key: "0", label: "One", href: "one.xhtml", depth: 0 },
				{ key: "1", label: "Two", href: "two.xhtml", depth: 0 },
				{ key: "2", label: "Three", href: "three.xhtml", depth: 1 },
			],
			// The word is found in the second chapter, at the sixth tenth.
			find: async (word: string, passage: string) => {
				ebook.finds.push({ word, passage });
				at = 5;
				place();
				return true;
			},
			goTo: async (target: string) => {
				at = target.startsWith("epubcfi(")
					? Number(/\/(\d+)\)$/.exec(target)?.[1] ?? 0)
					: ["one.xhtml", "two.xhtml", "three.xhtml"].indexOf(target) * 4;
				place();
			},
			// "whale" stands once in each chapter.
			search: async (query: string) =>
				query === "whale"
					? [
							{
								cfi: "epubcfi(/6/1)",
								excerpt: { pre: "a ", match: "whale", post: " in One" },
							},
							{
								cfi: "epubcfi(/6/7)",
								excerpt: { pre: "a ", match: "whale", post: " in Two" },
							},
						]
					: [],
			clearSearch: () => {},
			language: "de",
			speech: {
				sentences: () => [
					{ text: `Satz eins bei ${at}.`, start: 0, end: 1 },
					{ text: "Satz zwei.", start: 2, end: 3 },
				],
				mark: async (sentence: { text: string } | null) => {
					ebook.marked.push(sentence?.text ?? null);
				},
				nextSection: async () => false,
				onMoved: (listener: () => void) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
			},
			goToFraction: async (fraction: number) => {
				at = Math.round(fraction * 10);
				place();
			},
			goLeft: () => turn(-1),
			goRight: () => turn(1),
			prev: () => turn(-1),
			next: () => turn(1),
			onSelection: (listener: (s: unknown) => void) => {
				ebook.select = listener;
				ebook.listening = true;
				return () => {};
			},
			clearSelection: () => {
				ebook.cleared++;
			},
			setHighlights: (list: { cfi: string; color: string }[]) => {
				ebook.drawn = list;
			},
			onHighlight: (listener: (cfi: string) => void) => {
				ebook.tap = listener;
				return () => {};
			},
			setLook: (look: unknown) => ebook.looks.push(look),
			close: () => {},
		};
	},
}));

let server: FakeServer;

beforeEach(() => {
	vi.restoreAllMocks();
	localStorage.clear();
	setLocale(null);
	ebook.opened.length = 0;
	ebook.looks.length = 0;
	ebook.finds.length = 0;
	ebook.marked.length = 0;
	ebook.drawn = [];
	ebook.cleared = 0;
	ebook.listening = false;
	ebook.select = () => {};
	spoken.said.length = 0;
	spoken.cancelled = 0;
	vi.unstubAllGlobals();
	delete document.documentElement.dataset.theme;
	server = new FakeServer().install();
});

/** The library's own list of books, not the strip above it. */
const inBooks = () => ({
	findByRole: async (...args: Parameters<typeof screen.findByRole>) =>
		within(await screen.findByRole("region", { name: "Books" })).findByRole(
			...args,
		),
});

describe("the strip over the library", () => {
	beforeEach(() => localStorage.removeItem("gotome.strip.folded"));

	function reader() {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Emma")
			.withBook("Persuasion", { reading: { status: "reading" } })
			.withBook("Dusk", { reading: { status: "reading" } });
		server.progress["book-2"] = {
			ebook: {
				clientId: "phone",
				updatedAt: "2026-01-02T00:00:00Z",
				locator: "epubcfi(/6/8)",
				fraction: 0.25,
				fileId: "file-9",
			},
			finishes: 0,
		};
		server.progress["book-3"] = {
			ebook: {
				clientId: "phone",
				updatedAt: "2026-01-04T00:00:00Z",
				locator: "epubcfi(/6/2)",
				fraction: 0.6,
				fileId: "file-8",
			},
			finishes: 0,
		};
	}

	it("lists the books being read, the latest first, and the newest books", async () => {
		reader();
		renderApp("/");
		const strip = within(
			await screen.findByRole("region", { name: "Reading and new arrivals" }),
		);
		const going = within(
			await strip.findByRole("region", { name: "Continue reading" }),
		);
		const links = going.getAllByRole("link");
		expect(links.map((l) => l.getAttribute("href"))).toEqual([
			"/books/book-3/read/file-8",
			"/books/book-2/read/file-9",
		]);
		expect(links[0]).toHaveTextContent("60 % read");
		const fresh = within(
			strip.getByRole("region", { name: "New in the library" }),
		);
		expect(fresh.getAllByRole("link").map((l) => l.getAttribute("href"))).toContain(
			"/books/book-1",
		);
	});

	it("folds away, remembers it, and is not there for a filtered list", async () => {
		const person = userEvent.setup();
		reader();
		const { unmount } = renderApp("/");
		const toggle = await screen.findByRole("button", {
			name: "Reading and new arrivals",
		});
		expect(toggle).toHaveAttribute("aria-expanded", "true");
		await person.click(toggle);
		expect(toggle).toHaveAttribute("aria-expanded", "false");
		expect(localStorage.getItem("gotome.strip.folded")).toBe("1");
		unmount();

		const again = renderApp("/");
		expect(
			await screen.findByRole("button", { name: "Reading and new arrivals" }),
		).toHaveAttribute("aria-expanded", "false");
		again.unmount();
		renderApp("/?status=unread");
		await screen.findByRole("region", { name: "Books" });
		expect(
			screen.queryByRole("button", { name: "Reading and new arrivals" }),
		).not.toBeInTheDocument();
	});

	it("shows nothing for a library with nothing in it", async () => {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels");
		renderApp("/");
		expect(await screen.findByText("No books yet")).toBeInTheDocument();
		expect(
			screen.queryByRole("region", { name: "Reading and new arrivals" }),
		).not.toBeInTheDocument();
	});
});

describe("a fresh installation", () => {
	it("leads from any address through setup into the empty library", async () => {
		const person = userEvent.setup();
		const { router } = renderApp("/");

		expect(
			await screen.findByRole("heading", { name: "Welcome to GOtome" }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/setup");

		await person.type(screen.getByLabelText("User name"), "Steve");
		await person.type(screen.getByLabelText("Password"), "a long password");
		await person.click(
			screen.getByRole("button", { name: "Create the account" }),
		);

		expect(
			await screen.findByRole("heading", { name: "No library yet" }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/");
		expect(
			screen.getByRole("button", { name: "Account: Steve" }),
		).toBeInTheDocument();
		expect(server.requests).toContainEqual({
			method: "POST",
			path: "/setup",
			body: { username: "Steve", password: "a long password" },
		});
	});

	it("shows the server's message at the field it is about", async () => {
		const person = userEvent.setup();
		renderApp("/setup");

		await person.type(await screen.findByLabelText("User name"), "Steve");
		await person.type(screen.getByLabelText("Password"), "short");
		await person.click(
			screen.getByRole("button", { name: "Create the account" }),
		);

		const password = screen.getByLabelText("Password");
		await waitFor(() => expect(password).toBeInvalid());
		expect(password).toHaveAccessibleDescription(
			"A password has at least 8 characters.",
		);
	});

	it("names the app as text beside the hero, in a frame of fixed height", async () => {
		renderApp("/setup");
		await screen.findByRole("heading", { name: /Welcome/ });
		// One image for each theme; the stylesheet shows one.
		const [name] = await screen.findAllByRole("img", { name: "GOtome" });
		// The art is a background of a box that has its height, so the form
		// does not jump when it loads.
		expect(name?.closest(".hero-art")).toHaveClass("h-40");
	});

	it("sends the sign-in page to setup", async () => {
		const { router } = renderApp("/login");
		expect(
			await screen.findByRole("heading", { name: "Welcome to GOtome" }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/setup");
	});
});

describe("an installation that is set up", () => {
	beforeEach(() => {
		server.withAccount("Steve", "a long password");
	});

	it("asks for sign-in and then goes where the person was going", async () => {
		const person = userEvent.setup();
		const { router } = renderApp("/?view=grid");

		expect(
			await screen.findByRole("heading", { name: "Sign in" }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/login");
		expect(router.state.location.search).toEqual({ redirect: "/?view=grid" });

		await person.type(screen.getByLabelText("User name"), "steve");
		await person.type(screen.getByLabelText("Password"), "a long password");
		await person.click(screen.getByRole("button", { name: "Sign in" }));

		expect(
			await screen.findByRole("heading", { name: "Library" }),
		).toBeInTheDocument();
		expect(router.state.location.href).toBe("/?view=grid");
	});

	it("says why a sign-in failed and stays on the page", async () => {
		const person = userEvent.setup();
		const { router } = renderApp("/login");

		await person.type(await screen.findByLabelText("User name"), "steve");
		await person.type(screen.getByLabelText("Password"), "not the password");
		await person.click(screen.getByRole("button", { name: "Sign in" }));

		expect(await screen.findByRole("alert")).toHaveTextContent(
			"The user name or the password is wrong.",
		);
		expect(router.state.location.pathname).toBe("/login");
	});

	it("does not follow a redirect to another site", async () => {
		const person = userEvent.setup();
		const { router } = renderApp("/login?redirect=//evil.example/steal");

		await person.type(await screen.findByLabelText("User name"), "steve");
		await person.type(screen.getByLabelText("Password"), "a long password");
		await person.click(screen.getByRole("button", { name: "Sign in" }));

		expect(
			await screen.findByRole("heading", { name: "Library" }),
		).toBeInTheDocument();
		expect(router.state.location.href).toBe("/");
	});

	it("sends the browser to the identity provider with where the person was going", async () => {
		const person = userEvent.setup();
		const leaving = vi.spyOn(leave, "to").mockImplementation(() => {});
		server.signInMethods = { password: true, sso: { name: "Authentik" } };
		renderApp("/collections?page=2");

		await person.click(
			await screen.findByRole("button", { name: "Sign in with Authentik" }),
		);
		await waitFor(() =>
			expect(leaving).toHaveBeenCalledWith(
				"https://id.example/authorize?returnTo=%2Fcollections%3Fpage%3D2",
			),
		);
		// The password stays on offer beside it.
		expect(screen.getByLabelText("Password")).toBeInTheDocument();
	});

	it("offers only single sign-on when passwords are off, and says why one failed", async () => {
		server.signInMethods = { password: false, sso: { name: "Authentik" } };
		renderApp("/login?sso=no-role");

		expect(
			await screen.findByRole("button", { name: "Sign in with Authentik" }),
		).toBeInTheDocument();
		expect(screen.getByRole("alert")).toHaveTextContent(
			"Your groups at the identity provider give you no access here.",
		);
		expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
	});

	it("keeps setup closed", async () => {
		const { router } = renderApp("/setup");
		expect(
			await screen.findByRole("heading", { name: "Sign in" }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/login");
	});
});

describe("signed in", () => {
	beforeEach(() => {
		server.withAccount("Steve", "a long password").signedInAs("Steve");
	});

	it("shows the shell around the empty library", async () => {
		renderApp("/");

		expect(
			await screen.findByRole("heading", { name: "Library" }),
		).toBeInTheDocument();
		expect(screen.getByRole("navigation", { name: "Areas" })).toContainElement(
			screen.getByRole("link", { name: "Library" }),
		);
		const main = screen.getByRole("navigation", { name: "Main" });
		expect(main).toContainElement(screen.getByRole("link", { name: "All ebooks" }));
		expect(main).toContainElement(
			screen.getByRole("link", { name: "All audiobooks" }),
		);
		expect(
			decodeURIComponent(
				screen.getByRole("link", { name: "All audiobooks" }).getAttribute("href") ?? "",
			),
		).toContain('format=["m4b"');
		expect(
			screen.getByRole("link", { name: "Skip to the content" }),
		).toHaveAttribute("href", "#content");
	});

	it("leads to the profile from the navigation and the account menu", async () => {
		const person = userEvent.setup();
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita");
		const { router } = renderApp("/");

		const nav = within(await screen.findByRole("navigation", { name: "Main" }));
		expect(nav.getByRole("link", { name: "Profile" })).toHaveAttribute(
			"href",
			"/profile",
		);
		expect(nav.queryByRole("button", { name: "Administration" })).toBeNull();

		const account = screen.getByRole("button", { name: "Account: Rita" });
		expect(account).toHaveAttribute("aria-expanded", "false");
		await person.click(account);
		const menu = within(screen.getByRole("group", { name: "Account" }));
		expect(menu.getByText("Signed in as Rita")).toBeInTheDocument();
		expect(menu.getByText("Reader")).toBeInTheDocument();
		expect(menu.getByRole("link", { name: "E-readers" })).toHaveAttribute(
			"href",
			"/profile#devices",
		);
		await person.keyboard("{Escape}");
		expect(screen.queryByRole("group", { name: "Account" })).toBeNull();
		expect(account).toHaveFocus();

		await person.click(account);
		await person.click(
			within(screen.getByRole("group", { name: "Account" })).getByRole("link", {
				name: "Profile",
			}),
		);
		expect(
			await screen.findByRole("heading", { name: "Your account", level: 1 }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/profile");
		expect(screen.queryByRole("group", { name: "Account" })).toBeNull();
	});

	it("folds a group of the navigation, and keeps it folded", async () => {
		const person = userEvent.setup();
		const first = renderApp("/");

		const fold = await screen.findByRole("button", { name: "Administration" });
		expect(fold).toHaveAttribute("aria-expanded", "true");
		expect(screen.getByRole("link", { name: "Users" })).toBeInTheDocument();
		await person.click(fold);
		expect(fold).toHaveAttribute("aria-expanded", "false");
		expect(screen.queryByRole("link", { name: "Users" })).toBeNull();

		first.unmount();
		renderApp("/");
		expect(
			await screen.findByRole("button", { name: "Administration" }),
		).toHaveAttribute("aria-expanded", "false");
	});

	it("opens the navigation as a drawer from the menu button", async () => {
		const person = userEvent.setup();
		const { router } = renderApp("/");

		await person.click(await screen.findByRole("button", { name: "Menu" }));
		const drawer = within(screen.getByRole("dialog", { name: "Menu" }));
		await person.click(drawer.getByRole("link", { name: "Collections" }));

		expect(screen.queryByRole("dialog", { name: "Menu" })).toBeNull();
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/collections"),
		);
	});

	it("skips the sign-in page", async () => {
		const { router } = renderApp("/login");
		expect(
			await screen.findByRole("heading", { name: "Library" }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/");
	});

	it("signs out and asks for sign-in again", async () => {
		const person = userEvent.setup();
		const { router } = renderApp("/");

		await person.click(
			await screen.findByRole("button", { name: "Account: Steve" }),
		);
		await person.click(screen.getByRole("button", { name: "Sign out" }));

		expect(
			await screen.findByRole("heading", { name: "Sign in" }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/login");
		expect(server.session).toBeNull();
	});

	it("remembers the chosen colours", async () => {
		const person = userEvent.setup();
		const first = renderApp("/");

		await person.click(
			await screen.findByRole("button", { name: "Account: Steve" }),
		);
		await person.selectOptions(screen.getByLabelText("Colours"), "Dark");
		expect(document.documentElement.dataset.theme).toBe("dark");

		first.unmount();
		delete document.documentElement.dataset.theme;
		renderApp("/");
		await person.click(
			await screen.findByRole("button", { name: "Account: Steve" }),
		);
		expect(screen.getByLabelText("Colours")).toHaveValue("dark");
		expect(document.documentElement.dataset.theme).toBe("dark");

		await person.selectOptions(
			screen.getByLabelText("Colours"),
			"As the device",
		);
		expect(document.documentElement.dataset.theme).toBeUndefined();
	});

	it("says in the footer which version runs, and when another one does", async () => {
		const { queryClient } = renderApp("/");

		expect(
			await screen.findByRole("link", { name: "GOtome v0.5.0" }),
		).toHaveAttribute(
			"href",
			"https://github.com/praetorianer777/GoTome/releases/tag/v0.5.0",
		);
		expect(screen.queryByText(/A new version/)).not.toBeInTheDocument();

		server.build = { version: "0.6.0", commit: "1234567890ab" };
		await queryClient.refetchQueries({ queryKey: ["version"] });

		expect(
			await screen.findByText("A new version of GOtome is running."),
		).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
		expect(
			screen.getByRole("link", { name: "GOtome v0.5.0" }),
		).toBeInTheDocument();
	});

	it("tells an administrator in the footer that a newer release is out, and nobody else", async () => {
		vi.stubGlobal("EventSource", undefined);
		server.update = {
			current: "0.5.0",
			enabled: true,
			latest: "0.6.0",
			url: "https://github.com/praetorianer777/GoTome/releases/tag/v0.6.0",
			security: true,
			available: true,
		};
		server.withAccount("Ada", "a long password", "admin").signedInAs("Ada");
		renderApp("/");
		const link = await screen.findByRole("link", {
			name: "v0.6.0 available, with security fixes",
		});
		expect(link).toHaveAttribute(
			"href",
			"https://github.com/praetorianer777/GoTome/releases/tag/v0.6.0",
		);
	});

	it("asks a reader nothing about releases", async () => {
		vi.stubGlobal("EventSource", undefined);
		server.update = { ...server.update, latest: "0.6.0", available: true };
		server.withAccount("Rae", "a long password", "reader").signedInAs("Rae");
		renderApp("/");
		await screen.findByRole("link", { name: "GOtome v0.5.0" });
		expect(screen.queryByText(/available/)).not.toBeInTheDocument();
		expect(server.requests.some((r) => r.path === "/system/update")).toBe(
			false,
		);
	});

	it("shows the running and the latest version on the machine panel, with the way to upgrade", async () => {
		vi.stubGlobal("EventSource", undefined);
		server.update = {
			current: "0.5.0",
			enabled: true,
			latest: "0.6.0",
			publishedAt: "2026-11-01T10:00:00Z",
			checkedAt: "2026-11-09T09:00:00Z",
			url: "https://github.com/praetorianer777/GoTome/releases/tag/v0.6.0",
			security: false,
			available: true,
		};
		server.withAccount("Ada", "a long password", "admin").signedInAs("Ada");
		renderApp("/overview");
		const panel = within(
			await screen.findByRole("region", { name: "This machine" }),
		);
		expect(await panel.findByText("0.6.0 is out")).toBeInTheDocument();
		expect(panel.getByText(/Running: 0.5.0/)).toBeInTheDocument();
		expect(panel.getByText(/Checked/)).toBeInTheDocument();
		expect(panel.getByRole("link", { name: "How to upgrade" })).toHaveAttribute(
			"href",
			"https://github.com/praetorianer777/GoTome/blob/main/docs/backup-and-upgrade.md",
		);
	});

	it("says a build that is not a release is one, with its commit", async () => {
		server.build = { version: "dev", commit: "abcdef0123456" };
		renderApp("/");
		expect(
			await screen.findByText("GOtome dev (not a release, commit abcdef0)"),
		).toBeInTheDocument();
	});

	it("leaves the footer out of the readers", async () => {
		const { router } = renderApp("/");
		await screen.findByRole("link", { name: "GOtome v0.5.0" });

		await router.navigate({
			to: "/books/$bookId/listen",
			params: { bookId: "b1" },
		});

		await waitFor(() =>
			expect(
				screen.queryByRole("link", { name: "GOtome v0.5.0" }),
			).not.toBeInTheDocument(),
		);
	});

	it("answers an unknown address with a way back", async () => {
		renderApp("/no/such/page");
		expect(
			await screen.findByRole("heading", { name: "There is no page here" }),
		).toBeInTheDocument();
		expect(
			screen.getByRole("link", { name: "Back to the library" }),
		).toHaveAttribute("href", "/");
	});
});

describe("a server that does not answer", () => {
	it("says so and offers to try again", async () => {
		const person = userEvent.setup();
		server.withAccount("Steve", "a long password").signedInAs("Steve");
		server.down = true;
		renderApp("/");

		expect(await screen.findByRole("alert")).toHaveTextContent(
			"The server does not answer.",
		);

		server.down = false;
		await person.click(screen.getByRole("button", { name: "Try again" }));
		expect(
			await screen.findByRole("heading", { name: "Library" }),
		).toBeInTheDocument();
	});
});

describe("libraries", () => {
	it("tells an administrator with no library how to get started", async () => {
		const person = userEvent.setup();
		server.withAccount("Steve", "a long password").signedInAs("Steve");
		const { router } = renderApp("/");

		await person.click(
			await screen.findByRole("link", { name: "Add a library" }),
		);
		expect(
			await screen.findByRole("heading", { name: "Libraries", level: 1 }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/admin/libraries");
	});

	it("tells a reader with no library that there is none to see", async () => {
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita");
		renderApp("/");

		expect(
			await screen.findByRole("heading", { name: "No library yet" }),
		).toBeInTheDocument();
		expect(
			screen.getByText(/An administrator can add one/),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("link", { name: "Add a library" }),
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole("link", { name: "Libraries" }),
		).not.toBeInTheDocument();
	});

	it("keeps a reader out of the administration page", async () => {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels");
		const { router } = renderApp("/admin/libraries");

		expect(
			await screen.findByRole("heading", { name: "Novels" }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/");
	});

	it("adds a managed library and shows it on the library page", async () => {
		const person = userEvent.setup();
		server.withAccount("Steve", "a long password").signedInAs("Steve");
		renderApp("/admin/libraries");

		expect(
			await screen.findByText("There is no library yet."),
		).toBeInTheDocument();
		const form = within(screen.getByRole("region", { name: "Add a library" }));
		await person.type(form.getByLabelText("Name"), "Novels");
		await person.click(form.getByRole("button", { name: "Add the library" }));

		const row = await screen.findByRole("listitem", { name: "Novels" });
		expect(within(row).getByText("Managed by GOtome")).toBeInTheDocument();
		expect(form.getByLabelText("Name")).toHaveValue("");
		expect(server.requests).toContainEqual({
			method: "POST",
			path: "/libraries",
			body: { name: "Novels", mode: "managed", visibility: "shared" },
		});

		await person.click(screen.getByRole("link", { name: "Library" }));
		expect(
			await screen.findByRole("heading", { name: "Novels" }),
		).toBeInTheDocument();
	});

	it("asks for the folder of an existing one and shows what the server says about it", async () => {
		const person = userEvent.setup();
		server.withAccount("Steve", "a long password").signedInAs("Steve");
		renderApp("/admin/libraries");

		const form = within(
			await screen.findByRole("region", { name: "Add a library" }),
		);
		expect(form.queryByLabelText("Folder")).not.toBeInTheDocument();
		await person.selectOptions(
			form.getByLabelText("Kind"),
			"An existing folder",
		);
		await person.type(form.getByLabelText("Name"), "NAS");
		await person.type(form.getByLabelText("Folder"), "books");
		await person.click(form.getByRole("button", { name: "Add the library" }));

		await waitFor(() => expect(form.getByLabelText("Folder")).toBeInvalid());
		expect(form.getByLabelText("Folder")).toHaveAccessibleDescription(
			"Give the folder as a full path, such as /books.",
		);
	});

	it("renames, changes who sees it, and removes only after being asked twice", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Steve", "a long password")
			.signedInAs("Steve")
			.withLibrary("Novels")
			.withLibrary("NAS", {
				mode: "external",
				writable: false,
				rootPath: "/books",
			});
		renderApp("/admin/libraries");

		const novels = within(
			await screen.findByRole("listitem", { name: "Novels" }),
		);
		// Only a folder GOtome does not manage can be read-only.
		expect(
			novels.queryByRole("checkbox", { name: "GOtome may change files here" }),
		).not.toBeInTheDocument();
		await person.clear(novels.getByLabelText("Name"));
		await person.type(novels.getByLabelText("Name"), "Fiction");
		await person.click(novels.getByRole("button", { name: "Rename" }));
		const fiction = within(
			await screen.findByRole("listitem", { name: "Fiction" }),
		);

		await person.selectOptions(
			fiction.getByLabelText("Who sees it"),
			"Only its members",
		);
		await waitFor(() =>
			expect(server.libraries[0]?.visibility).toBe("private"),
		);

		const nas = within(screen.getByRole("listitem", { name: "NAS" }));
		expect(nas.getByText("/books")).toBeInTheDocument();
		await person.click(
			nas.getByRole("checkbox", { name: "GOtome may change files here" }),
		);
		await waitFor(() => expect(server.libraries[1]?.writable).toBe(true));

		await person.click(
			nas.getByRole("checkbox", {
				name: "Scan this folder by itself soon after files in it change",
			}),
		);
		await waitFor(() => expect(server.libraries[1]?.watch).toBe(false));

		await person.click(nas.getByRole("button", { name: "Remove" }));
		expect(server.libraries).toHaveLength(2);
		expect(
			nas.getByText("Remove it from GOtome? The folder and its files stay."),
		).toBeInTheDocument();
		await person.click(nas.getByRole("button", { name: "Keep" }));
		await person.click(nas.getByRole("button", { name: "Remove" }));
		await person.click(nas.getByRole("button", { name: "Remove" }));

		await waitFor(() =>
			expect(
				screen.queryByRole("listitem", { name: "NAS" }),
			).not.toBeInTheDocument(),
		);
		expect(server.libraries.map((l) => l.name)).toEqual(["Fiction"]);
	});

	it("refuses a read-only folder and says when a writable one could no longer be written", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Steve", "a long password")
			.signedInAs("Steve")
			.withLibrary("NAS", {
				mode: "external",
				writable: false,
				rootPath: "/books",
			})
			.withLibrary("Shelf", {
				mode: "external",
				writable: true,
				rootPath: "/shelf",
				unwritableSince: "2026-11-01T10:00:00Z",
				unwritableReason: "read-only file system",
			});
		server.readOnlyFolders = ["/books"];
		renderApp("/admin/libraries");

		const nas = within(await screen.findByRole("listitem", { name: "NAS" }));
		await person.click(
			nas.getByRole("checkbox", { name: "GOtome may change files here" }),
		);
		expect(
			await nas.findByText(
				"GOtome cannot write to /books: read-only file system.",
			),
		).toBeInTheDocument();
		expect(server.libraries[0]?.writable).toBe(false);

		const shelf = within(screen.getByRole("listitem", { name: "Shelf" }));
		expect(
			shelf.getByText(
				/GOtome cannot write to this folder: read-only file system/,
			),
		).toBeInTheDocument();
	});

	it("gives named people a private library and takes it away again", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Steve", "a long password")
			.withAccount("Rita", "a long password", "reader")
			.withAccount("Edith", "a long password", "editor")
			.withAccount("Ada", "a long password", "admin")
			.signedInAs("Steve")
			.withLibrary("Novels")
			.withLibrary("Diaries", { visibility: "private" });
		server.members.set("lib-2", ["id-Edith"]);
		renderApp("/admin/libraries");

		const diaries = within(
			await screen.findByRole("listitem", { name: "Diaries" }),
		);
		const members = within(
			await diaries.findByRole("region", { name: "Members" }),
		);
		expect(await members.findByText("Edith")).toBeInTheDocument();
		// Administrators see every library, so they are not offered.
		const choice = members.getByLabelText("Person");
		expect(
			within(choice)
				.getAllByRole("option")
				.map((o) => o.textContent),
		).toEqual(["Choose someone", "Rita"]);

		await person.selectOptions(choice, "Rita");
		await person.click(members.getByRole("button", { name: "Add" }));
		expect(await members.findByText("Rita")).toBeInTheDocument();
		expect(server.requests).toContainEqual({
			method: "PUT",
			path: "/libraries/lib-2/members/id-Rita",
			body: undefined,
		});
		expect(
			await members.findByText(
				"Everyone who is not an administrator is a member.",
			),
		).toBeInTheDocument();

		await person.click(members.getByRole("button", { name: "Remove Edith" }));
		await waitFor(() =>
			expect(
				members.queryByRole("button", { name: "Remove Edith" }),
			).not.toBeInTheDocument(),
		);
		expect(server.members.get("lib-2")).toEqual(["id-Rita"]);
		expect(
			within(members.getByLabelText("Person")).getByRole("option", {
				name: "Edith",
			}),
		).toBeInTheDocument();

		const novels = within(screen.getByRole("listitem", { name: "Novels" }));
		expect(
			novels.queryByRole("region", { name: "Members" }),
		).not.toBeInTheDocument();
		await person.selectOptions(
			novels.getByLabelText("Who sees it"),
			"Only its members",
		);
		expect(
			await novels.findByRole("region", { name: "Members" }),
		).toBeInTheDocument();
		expect(novels.getByText("No members yet.")).toBeInTheDocument();
	});

	it("lets an administrator scan a library and says what the scan found", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Steve", "a long password")
			.signedInAs("Steve")
			.withLibrary("Novels");
		server.scanFinds = {
			filesSeen: 12,
			filesAdded: 10,
			filesMissing: 2,
			booksAdded: 9,
		};
		renderApp("/admin/libraries");

		const row = within(await screen.findByRole("listitem", { name: "Novels" }));
		expect(row.getByRole("status")).toHaveTextContent("Not scanned yet.");
		await person.click(row.getByRole("button", { name: "Scan now" }));

		await waitFor(() =>
			expect(row.getByRole("status")).toHaveTextContent(
				/^Scanned .+: 12 files, 10 new, 2 missing\.$/,
			),
		);
		expect(server.requests).toContainEqual({
			method: "POST",
			path: "/libraries/lib-1/scans",
			body: undefined,
		});
	});

	it("previews what organising a library's files would move, and moves them", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Steve", "a long password")
			.signedInAs("Steve")
			.withLibrary("Novels");
		renderApp("/admin/libraries");

		const row = within(await screen.findByRole("listitem", { name: "Novels" }));
		const pattern = row.getByLabelText("Pattern");
		expect(pattern).toHaveValue("{author}/[{series}/][{series_index} - ]{title}.{ext}");
		expect(row.queryByRole("button", { name: /^Move \d+ files$/ })).not.toBeInTheDocument();

		await person.click(row.getByRole("button", { name: "Preview" }));
		expect(
			await row.findByText(/^2 of 3 files would move, 1 are in place, 1 get a number/),
		).toBeInTheDocument();
		const moves = within(row.getByRole("list", { name: "Moves" }));
		expect(moves.getAllByRole("listitem")).toHaveLength(2);
		expect(moves.getByText("Jane Austen/Emma (2).epub", { exact: false })).toBeInTheDocument();
		expect(moves.getByText("numbered")).toBeInTheDocument();

		await person.type(pattern, "x");
		expect(row.getByText(/The pattern changed since the preview/)).toBeInTheDocument();
		expect(row.getByRole("button", { name: "Move 2 files" })).toBeDisabled();
		await person.type(pattern, "{Backspace}");
		await person.click(row.getByRole("button", { name: "Move 2 files" }));

		expect(await row.findByText("The files are being moved in the background.")).toBeInTheDocument();
		expect(server.organiseRuns).toEqual([
			{ library: "lib-1", pattern: "{author}/[{series}/][{series_index} - ]{title}.{ext}" },
		]);
		expect(row.getByRole("link", { name: "Follow the run under Changes" })).toBeInTheDocument();
	});

	it("organises an external library only after it is writable and opted in", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Steve", "a long password")
			.signedInAs("Steve")
			.withLibrary("NAS", { mode: "external", writable: false, rootPath: "/books" });
		renderApp("/admin/libraries");

		const nas = within(await screen.findByRole("listitem", { name: "NAS" }));
		expect(nas.getByText(/Turn on "GOtome may change files here" first/)).toBeInTheDocument();
		expect(nas.getByRole("checkbox", { name: /rename and sort the files/ })).toBeDisabled();
		expect(nas.queryByLabelText("Pattern")).not.toBeInTheDocument();

		await person.click(nas.getByRole("checkbox", { name: "GOtome may change files here" }));
		await waitFor(() => expect(server.libraries[0]?.writable).toBe(true));
		expect(nas.queryByLabelText("Pattern")).not.toBeInTheDocument();
		await person.click(nas.getByRole("checkbox", { name: /rename and sort the files/ }));
		await waitFor(() => expect(server.libraries[0]?.organiseEnabled).toBe(true));
		expect(await nas.findByLabelText("Pattern")).toBeInTheDocument();
	});

	it("opens an external library to uploads only once it is writable", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Steve", "a long password")
			.signedInAs("Steve")
			.withLibrary("NAS", { mode: "external", writable: false, rootPath: "/books" });
		renderApp("/admin/libraries");

		const nas = within(await screen.findByRole("listitem", { name: "NAS" }));
		const upload = nas.getByRole("checkbox", { name: /Take uploads into this folder/ });
		expect(upload).toBeDisabled();

		await person.click(nas.getByRole("checkbox", { name: "GOtome may change files here" }));
		await waitFor(() => expect(server.libraries[0]?.writable).toBe(true));
		await person.click(nas.getByRole("checkbox", { name: /Take uploads into this folder/ }));
		await waitFor(() => expect(server.libraries[0]?.uploadEnabled).toBe(true));
		expect(await nas.findByLabelText("Pattern")).toBeInTheDocument();
		expect(nas.queryByRole("button", { name: /^Preview/ })).not.toBeInTheDocument();
	});

	it("shows a scan that is under way and one that failed", async () => {
		const scan = {
			id: "scan-1",
			libraryId: "lib-1",
			requestedAt: "2026-01-02T10:00:00Z",
			filesSeen: 0,
			filesAdded: 0,
			filesChanged: 0,
			filesMoved: 0,
			filesRestored: 0,
			filesMissing: 0,
			filesSkipped: 0,
			booksAdded: 0,
		};
		server
			.withAccount("Steve", "a long password")
			.signedInAs("Steve")
			.withLibrary("Novels", { lastScan: { ...scan, state: "running" } })
			.withLibrary("NAS", {
				lastScan: {
					...scan,
					state: "failed",
					error: "The library's folder could not be read.",
				},
			});
		renderApp("/admin/libraries");

		const novels = within(
			await screen.findByRole("listitem", { name: "Novels" }),
		);
		expect(novels.getByRole("status")).toHaveTextContent("Scanning…");
		// One scan at a time: the button waits for the one under way.
		expect(novels.getByRole("button", { name: "Scan now" })).toBeDisabled();

		const nas = within(screen.getByRole("listitem", { name: "NAS" }));
		expect(nas.getByRole("status")).toHaveTextContent(
			/failed\. The library's folder could not be read\.$/,
		);
		expect(nas.getByRole("button", { name: "Scan now" })).toBeEnabled();
	});

	it("lets an editor scan from the library page, and a reader only look", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Edith", "a long password", "editor")
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Edith")
			.withLibrary("Novels");
		server.scanFinds = { filesSeen: 3, filesAdded: 3, booksAdded: 2 };
		const { unmount } = renderApp("/");

		const section = within(
			await screen.findByRole("region", { name: "Novels" }),
		);
		expect(
			await screen.findByRole("heading", { name: "No books yet" }),
		).toBeInTheDocument();
		await person.click(section.getByRole("button", { name: "Scan now" }));
		await waitFor(() =>
			expect(section.getByRole("status")).toHaveTextContent(
				/3 files, 3 new\.$/,
			),
		);
		unmount();

		server.signedInAs("Rita");
		renderApp("/");
		const forReader = within(
			await screen.findByRole("region", { name: "Novels" }),
		);
		expect(forReader.getByRole("status")).toHaveTextContent(
			/3 files, 3 new\.$/,
		);
		expect(
			forReader.queryByRole("button", { name: "Scan now" }),
		).not.toBeInTheDocument();
	});
});

describe("books", () => {
	// The text of each book's card, leaving out the stand-in for a missing
	// cover, which carries the title again for the eye only.
	const cards = (books: ReturnType<typeof within>) =>
		books
			.getAllByRole("link", { name: /^(?!.*(Halden|Austen|Chronicles))/ })
			.map(
				(l: HTMLElement) =>
					`${l.lastElementChild?.textContent}${l.parentElement?.lastElementChild?.firstElementChild?.textContent}`,
			);

	function withShelf() {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withLibrary("Audio")
			.withBook("Persuasion", {
				contributors: [{ name: "Jane Austen", role: "author" }],
				files: [
					{
						id: "file-1",
						kind: "ebook",
						format: "epub",
						name: "Persuasion.epub",
						size: 1_400_000,
						missing: false,
						drm: false,
						extractState: "done",
					},
				],
			})
			.withBook(
				"Dusk",
				{
					subtitle: "Deluxe Edition",
					contributors: [
						{ name: "Henrik Halden", role: "author" },
						{ name: "Simon Brook", role: "narrator" },
					],
					series: "Dusk Chronicles",
					seriesIndex: 1,
					published: "1965",
					publisher: "Chilton",
					description: "A desert planet.\n\nAnd a boy.",
					tags: ["Science Fiction"],
					identifiers: [
						{ type: "isbn", value: "9780195001013", fromFile: true },
					],
					durationMs: 21 * 3600_000 + 2 * 60_000,
					files: [
						{
							id: "file-2",
							kind: "audio",
							format: "mp3",
							name: "Dusk 1.mp3",
							size: 400_000_000,
							missing: false,
							drm: false,
							part: 0,
							durationMs: 11 * 3600_000,
							extractState: "done",
						},
						{
							id: "file-3",
							kind: "audio",
							format: "mp3",
							name: "Dusk 2.mp3",
							size: 380_000_000,
							missing: true,
							drm: false,
							part: 1,
							extractState: "done",
						},
					],
				},
				"Audio",
			)
			.withBook("Emma", {
				contributors: [{ name: "Jane Austen", role: "author" }],
			});
	}

	it("shows every library's books, and one library's on request", async () => {
		const person = userEvent.setup();
		withShelf();
		const { router } = renderApp("/");

		const books = within(await screen.findByRole("region", { name: "Books" }));
		await waitFor(() =>
			expect(cards(books)).toEqual([
				"DuskHenrik Halden",
				"EmmaJane Austen",
				"PersuasionJane Austen",
			]),
		);

		await person.selectOptions(screen.getByLabelText("Library"), "Audio");
		await waitFor(() => expect(cards(books)).toHaveLength(1));
		expect(router.state.location.search).toEqual({ library: "lib-2" });
		expect(
			screen.getByRole("heading", { name: "Audio", level: 2 }),
		).toBeInTheDocument();
		// A reader is shown the scan, not the button that starts one.
		expect(
			screen.queryByRole("button", { name: "Scan now" }),
		).not.toBeInTheDocument();
	});

	it("sorts, and lists instead of showing covers", async () => {
		const person = userEvent.setup();
		withShelf();
		renderApp("/");
		const books = within(await screen.findByRole("region", { name: "Books" }));
		await waitFor(() => expect(cards(books)).toHaveLength(3));

		await person.selectOptions(screen.getByLabelText("Sort by"), "Author");
		await waitFor(() =>
			expect(cards(books)).toEqual([
				"DuskHenrik Halden",
				"EmmaJane Austen",
				"PersuasionJane Austen",
			]),
		);
		expect(
			server.requests.some(
				(r) => r.path.includes("sort=author") && r.path.includes("order=asc"),
			),
		).toBe(true);

		await person.selectOptions(
			screen.getByLabelText("Sort by"),
			"Recently added",
		);
		await waitFor(() =>
			expect(cards(books)).toEqual([
				"EmmaJane Austen",
				"DuskHenrik Halden",
				"PersuasionJane Austen",
			]),
		);

		await person.click(screen.getByRole("button", { name: "List" }));
		expect(screen.getByRole("button", { name: "List" })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		const rows = within(books.getByRole("table")).getAllByRole("row");
		expect(rows[1]).toHaveTextContent("Emma");
		expect(rows[2]).toHaveTextContent("Dusk");
	});

	it("loads a large library a page at a time", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels");
		for (let i = 0; i < 70; i++) {
			server.withBook(`Book ${String(i).padStart(2, "0")}`);
		}
		renderApp("/");
		const books = within(await screen.findByRole("region", { name: "Books" }));
		await waitFor(() => expect(books.getAllByRole("link")).toHaveLength(60));

		await person.click(books.getByRole("button", { name: "Show more" }));
		await waitFor(() => expect(books.getAllByRole("link")).toHaveLength(70));
		expect(
			books.queryByRole("button", { name: "Show more" }),
		).not.toBeInTheDocument();
	});

	it("keeps only the books near the window in the page of a long list", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels");
		for (let i = 0; i < 400; i++) {
			server.withBook(`Book ${String(i).padStart(3, "0")}`);
		}
		renderApp("/");
		const books = within(await screen.findByRole("region", { name: "Books" }));
		await waitFor(() => expect(books.getAllByRole("link")).toHaveLength(60));
		while (books.queryByRole("button", { name: "Show more" })) {
			await person.click(books.getByRole("button", { name: "Show more" }));
			await waitFor(() =>
				expect(
					books.queryByRole("button", { name: "Loading…" }),
				).not.toBeInTheDocument(),
			);
		}

		// Every book is loaded, but only the first rows are in the page.
		const list = books.getByRole("list");
		const cards = within(list).getAllByRole("listitem");
		expect(cards.length).toBeGreaterThan(0);
		expect(cards.length).toBeLessThan(60);
		expect(cards[0]).toHaveAttribute("aria-setsize", "400");
		expect(cards[0]).toHaveTextContent("Book 000");

		await person.click(screen.getByRole("button", { name: "List" }));
		const table = within(books.getByRole("table"));
		expect(books.getByRole("table")).toHaveAttribute("aria-rowcount", "401");
		const rows = table.getAllByRole("row");
		expect(rows.length).toBeLessThan(60);
		expect(rows[1]).toHaveAttribute("aria-rowindex", "2");
	});

	it("opens a book with what is known about it and its files", async () => {
		const person = userEvent.setup();
		withShelf();
		const { router } = renderApp("/");
		await person.click(await screen.findByRole("link", { name: "Dusk" }));

		expect(
			await screen.findByRole("heading", { name: "Dusk", level: 1 }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/books/book-2");
		for (const text of [
			"Deluxe Edition",
			"Read by Simon Brook",
			"Chilton",
			"1965",
			"21 h 2 min",
			"ISBN 9780195001013",
			"Science Fiction",
		]) {
			expect(screen.getByText(text)).toBeInTheDocument();
		}
		expect(screen.getByText(/^by/)).toHaveTextContent("by Henrik Halden");
		expect(screen.getByText(/^Book 1 of/)).toHaveTextContent(
			"Book 1 of Dusk Chronicles",
		);
		// An audiobook alone is listened to, not read.
		expect(screen.getByRole("link", { name: "Listen" })).toHaveAttribute(
			"href",
			"/books/book-2/listen",
		);
		expect(
			screen.queryByRole("link", { name: "Read" }),
		).not.toBeInTheDocument();
		const files = within(screen.getByRole("region", { name: "Files" }));
		const download = files.getByRole("link", { name: "Download Dusk 1.mp3" });
		expect(download).toHaveAttribute("href", "/api/v1/files/file-2/download");
		expect(
			files.getByText(/Part 2 · Not in the folder any more/),
		).toBeInTheDocument();
		// A file that is gone cannot be downloaded.
		expect(
			files.queryByRole("link", { name: "Download Dusk 2.mp3" }),
		).not.toBeInTheDocument();

		await person.click(
			screen.getByRole("link", { name: "Back to the library" }),
		);
		expect(
			await screen.findByRole("region", { name: "Books" }),
		).toBeInTheDocument();
	});

	it("lets long values on a book's page break anywhere, and lists each identifier on a line", async () => {
		const word =
			"Donaudampfschifffahrtsgesellschaftskapitänswitwenrentenversicherung";
		const fileName = `Roswitha_Hoff_-_Sternwanderer_01_-_${word}.epub`;
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook(`Sternwanderer 01 - Leuchtturmwärter ${word}`, {
				contributors: [
					...Array.from({ length: 6 }, (_, i) => ({
						name: `Margaret Lindholm-${word}-${i}`,
						role: "author" as const,
					})),
					{ name: `Uta ${word}`, role: "translator" as const },
				],
				series: `Die Regenwildnis-Chroniken ${word}`,
				publisher: `Penhaligon-Verlag-${word}`,
				tags: [word],
				identifiers: [
					{ type: "isbn", value: "9783764530605", fromFile: true },
					{ type: "uuid", value: `urn:uuid:${word}`, fromFile: true },
				],
				files: [
					{
						id: "file-1",
						kind: "ebook",
						format: "epub",
						name: fileName,
						size: 1_400_000,
						missing: false,
						drm: false,
						extractState: "done",
					},
				],
			});
		renderApp("/books/book-1");

		const title = await screen.findByRole("heading", { level: 1 });
		// jsdom lays nothing out: the browser test (book-layout.spec.ts)
		// measures the boxes; here the rule they depend on is held.
		expect(title.closest("article")).toHaveClass("wrap-anywhere");
		const details = within(screen.getByRole("region", { name: "Details" }));
		expect(details.getByText(`Penhaligon-Verlag-${word}`)).toBeInTheDocument();
		expect(details.getByText(`Uta ${word}`)).toBeInTheDocument();
		expect(details.getByText("ISBN 9783764530605")).toBeInTheDocument();
		expect(details.getByText(`UUID urn:uuid:${word}`)).toBeInTheDocument();
		expect(
			within(screen.getByRole("region", { name: "Files" })).getByText(fileName),
		).toBeInTheDocument();
		expect(screen.getByText(word, { selector: "li" })).toBeInTheDocument();
	});

	it("says so when a book is not there", async () => {
		withShelf();
		renderApp("/books/book-99");
		expect(
			await screen.findByText(
				"There is no such book, or it is in a library you may not see.",
			),
		).toBeInTheDocument();
	});
});

describe("uploads", () => {
	const book = (name: string, content: string) => new File([content], name);

	it("adds the files an editor picks, and says which the library had already", async () => {
		const person = userEvent.setup({ applyAccept: false });
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels")
			// External libraries are only read, so they are not offered.
			.withLibrary("Archive", { mode: "external", writable: false });
		const { router } = renderApp("/");

		await person.click(await screen.findByRole("link", { name: "Add books" }));
		expect(
			await screen.findByRole("heading", { name: "Add books", level: 1 }),
		).toBeInTheDocument();
		expect(
			screen.getByText("Drop files here to add them to Novels, or"),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("combobox", { name: "Into the library" }),
		).not.toBeInTheDocument();

		await person.upload(screen.getByLabelText("Choose files"), [
			book("Emma.epub", "an epub"),
			book("Emma copy.epub", "an epub"),
			book("notes.txt", "not a book"),
		]);

		const emma = within(
			await screen.findByRole("listitem", { name: "Emma.epub" }),
		);
		expect(await emma.findByText("Added.")).toBeInTheDocument();
		const copy = within(
			screen.getByRole("listitem", { name: "Emma copy.epub" }),
		);
		expect(
			await copy.findByText(
				"Already in the library as “Emma”, so not added again.",
			),
		).toBeInTheDocument();
		expect(copy.getByRole("link", { name: "Open the book" })).toHaveAttribute(
			"href",
			"/books/book-1",
		);
		const notes = within(screen.getByRole("listitem", { name: "notes.txt" }));
		expect(
			await notes.findByText("GOtome does not read this kind of file."),
		).toBeInTheDocument();
		expect(
			server.requests.filter((r) => r.path === "/libraries/lib-1/uploads"),
		).toHaveLength(3);

		await person.click(
			screen.getByRole("button", { name: "Clear the finished ones" }),
		);
		expect(
			screen.queryByRole("listitem", { name: "Emma.epub" }),
		).not.toBeInTheDocument();

		await person.click(screen.getByRole("link", { name: "Library" }));
		expect(
			await inBooks().findByRole("link", { name: /^Emma/ }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/");
	});

	it("offers an external library only while it is writable and opened for uploads", async () => {
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Archive", { mode: "external", writable: true, uploadEnabled: true })
			.withLibrary("Closed", { mode: "external", writable: true });
		renderApp("/upload");

		expect(
			await screen.findByText("Drop files here to add them to Archive, or"),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("combobox", { name: "Into the library" }),
		).not.toBeInTheDocument();
	});

	it("takes files dropped on the page, into the library chosen", async () => {
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withLibrary("Poetry");
		const person = userEvent.setup();
		renderApp("/upload");

		await person.selectOptions(
			await screen.findByRole("combobox", { name: "Into the library" }),
			"Poetry",
		);
		fireEvent.drop(screen.getByRole("region", { name: "Files to add" }), {
			dataTransfer: { files: [book("Odes.pdf", "a pdf")] },
		});

		const odes = within(
			await screen.findByRole("listitem", { name: "Odes.pdf" }),
		);
		expect(await odes.findByText("Added.")).toBeInTheDocument();
		expect(server.requests).toContainEqual({
			method: "POST",
			path: "/libraries/lib-2/uploads",
			body: { file: "Odes.pdf" },
		});
	});

	it("says what to do when there is no library to add to", async () => {
		server
			.withAccount("Steve", "a long password")
			.signedInAs("Steve")
			.withLibrary("Archive", { mode: "external" });
		renderApp("/upload");

		expect(await screen.findByText(/there is none yet/)).toBeInTheDocument();
		expect(
			screen.getByRole("link", { name: "Add a library" }),
		).toBeInTheDocument();
		expect(screen.queryByLabelText("Choose files")).not.toBeInTheDocument();
	});

	it("keeps a reader out", async () => {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels");
		const { router } = renderApp("/upload");

		expect(
			await screen.findByRole("heading", { name: "Novels" }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/");
		expect(
			screen.queryByRole("link", { name: "Add books" }),
		).not.toBeInTheDocument();
	});
});

describe("filters", () => {
	const titles = () =>
		within(screen.getByRole("region", { name: "Books" }))
			.getAllByRole("link")
			.filter((l) => l.getAttribute("href")?.startsWith("/books/"))
			.map((l) => l.lastElementChild?.textContent);

	function withShelf() {
		const author = (name: string) => [{ name, role: "author" as const }];
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Emma", {
				contributors: author("Jane Austen"),
				language: "en-GB",
				published: "1815",
				tags: ["Fiction", "Classics"],
			})
			.withBook("Persuasion", {
				contributors: author("Jane Austen"),
				language: "en",
				published: "1817",
				tags: ["Fiction"],
			})
			.withBook("Jane Eyre", {
				contributors: author("Charlotte Brontë"),
				language: "en",
				published: "1847",
				tags: ["Fiction"],
			})
			.withBook("Der Process", {
				contributors: author("Franz Kafka"),
				language: "de",
				published: "1925",
			});
	}

	it("narrows the books by what is picked, and counts what is left", async () => {
		const person = userEvent.setup();
		withShelf();
		const { router } = renderApp("/");
		const filters = within(
			await screen.findByRole("complementary", { name: "Filters" }),
		);

		await person.click(
			await filters.findByRole("checkbox", { name: "Jane Austen (2)" }),
		);
		await waitFor(() => expect(titles()).toEqual(["Emma", "Persuasion"]));
		expect(router.state.location.search).toMatchObject({
			author: ["jane austen"],
		});
		// Another author widens the list; the tags count only what is shown.
		expect(
			await filters.findByRole("checkbox", { name: "Classics (1)" }),
		).toBeInTheDocument();
		expect(
			filters.getByRole("checkbox", { name: "Fiction (2)" }),
		).toBeInTheDocument();
		await person.click(
			filters.getByRole("checkbox", { name: "Charlotte Brontë (1)" }),
		);
		await waitFor(() =>
			expect(titles()).toEqual(["Emma", "Jane Eyre", "Persuasion"]),
		);

		await person.click(filters.getByRole("checkbox", { name: "1810s (2)" }));
		await waitFor(() => expect(titles()).toEqual(["Emma", "Persuasion"]));
		expect(server.requests.at(-1)?.path).toContain("filter=");

		await person.click(
			filters.getByRole("button", { name: "Clear the filters" }),
		);
		await waitFor(() => expect(titles()).toHaveLength(4));
		expect(router.state.location.search).not.toHaveProperty("author");
	});

	it("opens filtered from a shared address, and says when nothing matches", async () => {
		const person = userEvent.setup();
		withShelf();
		const pick = (field: string, values: string[]) =>
			`${field}=${encodeURIComponent(JSON.stringify(values))}`;
		const { unmount } = renderApp(`/?${pick("language", ["de"])}`);

		await waitFor(() => expect(titles()).toEqual(["Der Process"]));
		const filters = within(
			screen.getByRole("complementary", { name: "Filters" }),
		);
		expect(filters.getByRole("checkbox", { name: "German (1)" })).toBeChecked();
		unmount();

		// The panel offers nothing that would leave no book, but an address may.
		renderApp(
			`/?${pick("language", ["de"])}&${pick("author", ["jane austen"])}`,
		);
		expect(
			await screen.findByRole("heading", { name: "No book matches" }),
		).toBeInTheDocument();
		// What was picked stays in view, to be taken back.
		const picked = within(
			screen.getByRole("complementary", { name: "Filters" }),
		);
		expect(
			await picked.findByRole("checkbox", { name: "jane austen (0)" }),
		).toBeChecked();
		await person.click(
			within(screen.getByRole("region", { name: "Books" })).getByRole(
				"button",
				{ name: "Clear the filters" },
			),
		);
		await waitFor(() => expect(titles()).toHaveLength(4));
	});

	it("finds the books with files missing from the folder, and marks those with none left", async () => {
		const person = userEvent.setup();
		const file = (id: string, format: string, missing: boolean) => ({
			id,
			kind: "ebook" as const,
			format,
			name: `${id}.${format}`,
			size: 1000,
			missing,
			drm: false,
			extractState: "done" as const,
		});
		withShelf();
		server.books[0]!.files = [
			file("emma", "epub", false),
			file("emma-pdf", "pdf", true),
		];
		server.books[2]!.files = [file("eyre", "mobi", true)];
		server.books[3]!.files = [file("process", "pdf", false)];
		renderApp("/");
		const filters = within(
			await screen.findByRole("complementary", { name: "Filters" }),
		);
		expect(
			await filters.findByRole("checkbox", {
				name: "None left in the folder (1)",
			}),
		).toBeInTheDocument();
		await person.click(
			filters.getByRole("checkbox", {
				name: "Some missing from the folder (2)",
			}),
		);
		await waitFor(() => expect(titles()).toEqual(["Emma", "Jane Eyre"]));

		const books = within(screen.getByRole("region", { name: "Books" }));
		const marks = books.getAllByText("Files missing");
		expect(marks).toHaveLength(1);
		expect(marks[0]?.closest("li")).toHaveTextContent("Jane Eyre");
		await person.click(screen.getByRole("button", { name: "List" }));
		const row = (await books.findByRole("link", { name: "Jane Eyre" })).closest(
			"tr",
		);
		expect(row).toHaveTextContent("Files missing");
		expect(
			books.getByRole("link", { name: "Emma" }).closest("tr"),
		).not.toHaveTextContent("Files missing");
	});

	it("finds the books slow on e-readers and says why on the book's page", async () => {
		const person = userEvent.setup();
		withShelf();
		server.books[1]!.files = [
			{
				id: "tower",
				kind: "ebook",
				format: "epub",
				name: "Schwalbenturm.epub",
				size: 5_000_000,
				missing: false,
				drm: false,
				extractState: "done",
				ereader: {
					findings: [
						"large-document",
						"large-fonts",
						"large-image",
						"missing-resources",
					],
					largestDocument: 1_280_000,
					fonts: 8,
					fontBytes: 3_500_000,
					largestImage: 1_500_000,
					imageWidth: 3000,
					imageHeight: 2000,
					missingResources: ["OEBPS/gone.jpg"],
					malformedDocuments: [],
					brokenTocEntries: [],
				},
			},
		];
		server.books[0]!.files = [
			{
				id: "emma",
				kind: "ebook",
				format: "epub",
				name: "Emma.epub",
				size: 1000,
				missing: false,
				drm: false,
				extractState: "done",
				ereader: {
					findings: [],
					largestDocument: 40_000,
					fonts: 0,
					fontBytes: 0,
					largestImage: 0,
					imageWidth: 0,
					imageHeight: 0,
					missingResources: [],
					malformedDocuments: [],
					brokenTocEntries: [],
				},
			},
		];
		const slow = server.books[1]!.title;
		renderApp("/");
		const filters = within(
			await screen.findByRole("complementary", { name: "Filters" }),
		);
		await person.click(
			await filters.findByRole("checkbox", {
				name: "Large embedded fonts (1)",
			}),
		);
		await waitFor(() => expect(titles()).toEqual([slow]));

		await person.click(
			screen.getByRole("link", { name: new RegExp(`^${slow}`) }),
		);
		const files = within(await screen.findByRole("region", { name: "Files" }));
		expect(files.getByText("May be slow on e-readers:")).toBeInTheDocument();
		expect(
			files.getByText(
				"One chapter file holds 1.3 MB, which an e-reader lays out at once",
			),
		).toBeInTheDocument();
		expect(files.getByText("8 embedded fonts take 3.5 MB")).toBeInTheDocument();
		expect(
			files.getByText("Images up to 3000 × 2000 pixels and 1.5 MB"),
		).toBeInTheDocument();
		expect(
			files.getByText("Files the EPUB lists but lacks: 1"),
		).toBeInTheDocument();
	});
});

describe("quick search", () => {
	function withShelf() {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Moorwalker", {
				contributors: [{ name: "Bastian Landorf", role: "author" }],
			})
			.withBook("The Path of Lanterns", {
				contributors: [{ name: "Bastian Landorf", role: "author" }],
			})
			.withBook("Emma", {
				contributors: [{ name: "Jane Austen", role: "author" }],
			});
	}

	it("finds a misspelt author and opens a book from the keyboard", async () => {
		const person = userEvent.setup();
		withShelf();
		const { router } = renderApp("/");
		await screen.findByRole("heading", { name: "Library", level: 1 });

		// "/" anywhere on the page comes to the search box.
		await person.keyboard("/");
		const box = screen.getByRole("combobox", { name: "Search books" });
		expect(box).toHaveFocus();
		await person.type(box, "Landorff");

		const results = await screen.findByRole("listbox", { name: "Books found" });
		// Two books, the list of every book found, and last the search of
		// their text.
		await waitFor(() =>
			expect(within(results).getAllByRole("option")).toHaveLength(4),
		);
		expect(within(results).getAllByRole("option")[2]).toHaveTextContent(
			"Every book like “Landorff”",
		);
		expect(within(results).getAllByRole("option")[3]).toHaveTextContent(
			"Search the text of the books for “Landorff”",
		);
		expect(box).toHaveAttribute("aria-expanded", "true");

		await person.keyboard("{ArrowDown}{ArrowDown}");
		expect(within(results).getAllByRole("option")[1]).toHaveAttribute(
			"aria-selected",
			"true",
		);
		await person.keyboard("{Enter}");
		expect(
			await screen.findByRole("heading", {
				name: "The Path of Lanterns",
				level: 1,
			}),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/books/book-2");
		expect(box).toHaveValue("");
	});

	it("lists every book found on Enter, as the library does", async () => {
		const person = userEvent.setup();
		withShelf();
		const { router } = renderApp("/");
		const box = await screen.findByRole("combobox", { name: "Search books" });
		await person.type(box, "Landorff");
		const results = await screen.findByRole("listbox", { name: "Books found" });
		await waitFor(() =>
			expect(
				within(results).getByRole("option", { name: "Every book like “Landorff”" }),
			).toBeInTheDocument(),
		);

		// Nothing chosen: Enter is the list, not the first book.
		await person.keyboard("{Enter}");
		expect(
			await screen.findByRole("heading", {
				name: "Books like “Landorff”",
				level: 1,
			}),
		).toBeInTheDocument();
		expect(router.state.location.search).toMatchObject({ q: "Landorff" });
		const list = screen.getByRole("region", { name: "Books" });
		await waitFor(() =>
			expect(within(list).getAllByRole("link", { name: /Path of Lanterns|Moorwalker/ })).toHaveLength(2),
		);
		expect(within(list).queryByRole("link", { name: /Emma/ })).not.toBeInTheDocument();
		const asked = server.requests.find(
			(r) => r.path.startsWith("/books?") && r.path.includes("words"),
		);
		expect(asked?.path).toContain("like");
		// The library's own controls work on it: the selection is there.
		expect(screen.getByRole("button", { name: "Select books" })).toBeInTheDocument();

		await person.click(screen.getByRole("button", { name: "Show the whole library" }));
		expect(
			await screen.findByRole("heading", { name: "Library", level: 1 }),
		).toBeInTheDocument();
		await waitFor(() =>
			expect(within(screen.getByRole("region", { name: "Books" })).getAllByRole("link", { name: /Emma/ }).length).toBeGreaterThan(0),
		);
	});

	it("waits for three letters, says when nothing is found, and closes on Escape", async () => {
		const person = userEvent.setup();
		withShelf();
		renderApp("/");
		const box = await screen.findByRole("combobox", { name: "Search books" });

		await person.type(box, "em");
		await new Promise((r) => setTimeout(r, 300));
		expect(
			server.requests.some((r) => r.path.startsWith("/books/search")),
		).toBe(false);

		await person.type(box, "ma");
		const results = await screen.findByRole("listbox", { name: "Books found" });
		await waitFor(() =>
			expect(
				within(results).getByRole("option", { name: /Emma/ }),
			).toBeInTheDocument(),
		);
		await person.keyboard("{Escape}");
		expect(box).toHaveAttribute("aria-expanded", "false");

		await person.clear(box);
		await person.type(box, "qwertz");
		expect(
			await screen.findByText("No title, author or series looks like that."),
		).toBeInTheDocument();
	});
});

describe("settings", () => {
	it("lets an administrator set a token that is never shown again", async () => {
		const person = userEvent.setup();
		server.withAccount("Steve", "a long password").signedInAs("Steve");
		renderApp("/");

		await person.click(await screen.findByRole("link", { name: "Settings" }));
		expect(
			await screen.findByRole("heading", { name: "Settings", level: 1 }),
		).toBeInTheDocument();
		const token = screen.getByLabelText("Hardcover API token");
		expect(token).toHaveAttribute("type", "password");
		expect(
			screen.getByText(/Needed to look books up on Hardcover\. Not set\./),
		).toBeInTheDocument();

		await person.type(token, "hc-secret");
		await person.clear(screen.getByLabelText("Language for book details"));
		await person.type(
			screen.getByLabelText("Language for book details"),
			"deutsch",
		);
		await person.click(screen.getByRole("button", { name: "Save" }));
		expect(
			await screen.findByText(
				"Give a language as its two-letter code, such as en or de.",
			),
		).toBeInTheDocument();
		expect(server.secrets.size).toBe(0);

		await person.clear(screen.getByLabelText("Language for book details"));
		await person.type(screen.getByLabelText("Language for book details"), "de");
		await person.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByRole("status")).toHaveTextContent("Saved.");
		expect(server.secrets.get("metadata.hardcoverToken")).toBe("hc-secret");
		// The field is empty again and only says that a token is there.
		expect(screen.getByLabelText("Hardcover API token")).toHaveValue("");
		expect(screen.getByText(/Saved on/)).toBeInTheDocument();
		expect(screen.getByLabelText("Language for book details")).toHaveValue(
			"de",
		);
		expect(document.body.textContent).not.toContain("hc-secret");
		// Only what changed was sent: the Google key stays as it was.
		expect(server.requests.at(-1)?.body).toEqual({
			values: {
				"metadata.hardcoverToken": "hc-secret",
				"metadata.language": "de",
			},
		});

		await person.click(
			screen.getByRole("button", { name: "Remove the Hardcover API token" }),
		);
		await waitFor(() =>
			expect(server.secrets.has("metadata.hardcoverToken")).toBe(false),
		);
		expect(
			await screen.findByText(
				/Needed to look books up on Hardcover\. Not set\./,
			),
		).toBeInTheDocument();
	});

	it("offers each setting of a few values as a choice, in sections", async () => {
		const person = userEvent.setup();
		server.withAccount("Steve", "a long password").signedInAs("Steve");
		const { router } = renderApp("/admin/settings");

		const sections = within(
			await screen.findByRole("navigation", { name: "Sections" }),
		);
		expect(sections.getAllByRole("link").map((l) => l.textContent)).toEqual([
			"Sign-in",
			"Book details",
			"Similar books and search",
			"Genres",
		]);
		expect(sections.getByRole("link", { name: "Genres" })).toHaveAttribute(
			"href",
			"#settings-genres",
		);
		// The page's <base href="/"> would take a bare "#…" to the start page
		// (#521): the link scrolls and focuses within the page instead.
		const scroll = vi.fn();
		Element.prototype.scrollIntoView = scroll;
		try {
			await person.click(sections.getByRole("link", { name: "Genres" }));
			expect(scroll).toHaveBeenCalled();
			expect(screen.getByRole("region", { name: "Genres" })).toHaveFocus();
			expect(router.state.location.pathname).toBe("/admin/settings");
		} finally {
			delete (Element.prototype as Partial<Element>).scrollIntoView;
		}
		const signIn = within(screen.getByRole("region", { name: "Sign-in" }));
		const passwords = signIn.getByRole("switch", {
			name: "Sign in with a password",
		});
		expect(passwords).toBeChecked();
		await person.click(passwords);
		expect(passwords).not.toBeChecked();

		const genres = within(
			screen.getByRole("region", { name: "Genres" }),
		).getByRole("combobox", { name: "Genres for books" });
		expect(genres).toHaveValue("ensemble");
		expect(
			within(genres)
				.getAllByRole("option")
				.map((o) => o.textContent),
		).toEqual([
			"Off: write nothing",
			"Tags only (tags)",
			"Tags and the books most like them (neighbours)",
			"Tags, and the books' words, text and nearest books together (ensemble)",
		]);
		await person.selectOptions(genres, "Tags only (tags)");

		const sources = within(
			screen.getByRole("group", { name: "Sources to ask" }),
		);
		await person.click(sources.getByRole("checkbox", { name: "Crossref" }));
		await person.click(
			sources.getByRole("checkbox", { name: "Open Library" }),
		);
		// Asking no source at all is what turning the lookups off is for.
		expect(sources.getByRole("checkbox", { name: "Hardcover" })).toBeDisabled();

		await person.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByRole("status")).toHaveTextContent("Saved.");
		expect(server.requests.find((r) => r.method === "PATCH")?.body).toEqual({
			values: {
				"auth.passwords": "off",
				"genres.suggest": "tags",
				"metadata.providers": "hardcover",
			},
		});
		expect(
			screen.getByRole("switch", { name: "Sign in with a password" }),
		).not.toBeChecked();
	});

	it("offers the embedding models with what each takes, and asks before one that embeds every book again", async () => {
		const person = userEvent.setup();
		server.withAccount("Steve", "a long password").signedInAs("Steve");
		renderApp("/admin/settings");

		const choice = await screen.findByRole("combobox", {
			name: "Language model",
		});
		expect(choice).toHaveValue("multilingual-e5-small");
		expect(
			within(choice)
				.getAllByRole("option")
				.map((o) => o.textContent),
		).toEqual([
			"multilingual-e5-small (in use)",
			"multilingual-e5-small-fp32",
			"bge-m3",
		]);
		const models = within(
			screen.getByRole("list", { name: "The models to choose from" }),
		);
		const bge = within(models.getByRole("listitem", { name: "bge-m3" }));
		expect(bge.getByText("1024 dimensions")).toBeInTheDocument();
		expect(
			bge.getByText(
				"2.3 GB to download, about 3.2 GB of memory on the CPU (an estimate).",
			),
		).toBeInTheDocument();
		expect(
			bge.getByText(/^Cannot run here: not downloaded/),
		).toBeInTheDocument();
		expect(
			bge.getByText(
				"Has vectors for 110 of 120 books' descriptions and 95 of 100 books' text.",
			),
		).toBeInTheDocument();
		expect(
			within(
				models.getByRole("listitem", { name: "multilingual-e5-small" }),
			).getByText("Runs here: its files are downloaded."),
		).toBeInTheDocument();

		await person.selectOptions(choice, "multilingual-e5-small-fp32");
		await person.click(screen.getByRole("button", { name: "Save" }));
		let dialog = within(
			await screen.findByRole("alertdialog", {
				name: "Switch to multilingual-e5-small-fp32?",
			}),
		);
		expect(
			dialog.getByText(
				/has vectors for 0 of 120 books\. Every other book is embedded again/,
			),
		).toBeInTheDocument();
		expect(
			dialog.getByRole("button", { name: "Keep the model in use" }),
		).toHaveFocus();
		await person.click(
			dialog.getByRole("button", { name: "Keep the model in use" }),
		);
		expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
		expect(server.requests.some((r) => r.method === "PATCH")).toBe(false);

		await person.click(screen.getByRole("button", { name: "Save" }));
		dialog = within(await screen.findByRole("alertdialog"));
		await person.click(
			dialog.getByRole("button", { name: "Switch and embed again" }),
		);
		expect(await screen.findByRole("status")).toHaveTextContent("Saved.");
		expect(server.requests.find((r) => r.method === "PATCH")?.body).toEqual({
			values: { "embedding.model": "multilingual-e5-small-fp32" },
		});
		expect(
			await screen.findByRole("option", {
				name: "multilingual-e5-small-fp32 (in use)",
			}),
		).toBeInTheDocument();
	});

	it("switches to a model that has most books' vectors without asking", async () => {
		const person = userEvent.setup();
		server.withAccount("Steve", "a long password").signedInAs("Steve");
		renderApp("/admin/settings");

		await person.selectOptions(
			await screen.findByRole("combobox", { name: "Language model" }),
			"bge-m3",
		);
		await person.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByRole("status")).toHaveTextContent("Saved.");
		expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
		expect(server.requests.find((r) => r.method === "PATCH")?.body).toEqual({
			values: { "embedding.model": "bge-m3" },
		});
	});

	it("removes a model not in use once asked", async () => {
		const person = userEvent.setup();
		server.withAccount("Steve", "a long password").signedInAs("Steve");
		renderApp("/admin/settings");

		const models = within(
			await screen.findByRole("list", { name: "The models to choose from" }),
		);
		const bge = within(models.getByRole("listitem", { name: "bge-m3" }));
		expect(
			bge.getByText("Takes 2.3 GB on disk and about 1.1 MB in the database."),
		).toBeInTheDocument();
		expect(bge.getByText(/^Not in use since .*; its files and vectors are removed on /)).toBeInTheDocument();
		const small = within(
			models.getByRole("listitem", { name: "multilingual-e5-small" }),
		);
		expect(small.queryByRole("button", { name: /Remove/ })).not.toBeInTheDocument();
		expect(
			within(
				models.getByRole("listitem", { name: "multilingual-e5-small-fp32" }),
			).queryByRole("button", { name: /Remove/ }),
		).not.toBeInTheDocument();

		await person.click(bge.getByRole("button", { name: "Remove bge-m3 now" }));
		let dialog = within(
			await screen.findByRole("alertdialog", { name: "Remove bge-m3?" }),
		);
		expect(
			dialog.getByText(/Switching back to it later means downloading it and embedding every book again/),
		).toBeInTheDocument();
		expect(dialog.getByRole("button", { name: "Keep it" })).toHaveFocus();
		await person.click(dialog.getByRole("button", { name: "Keep it" }));
		expect(server.removedModels).toEqual([]);

		await person.click(bge.getByRole("button", { name: "Remove bge-m3 now" }));
		dialog = within(await screen.findByRole("alertdialog"));
		await person.click(dialog.getByRole("button", { name: "Remove" }));
		expect(
			await screen.findByText(/^Removal of bge-m3 is queued/),
		).toBeInTheDocument();
		expect(server.removedModels).toEqual(["bge-m3"]);
		expect(server.requests.some((r) => r.method === "PATCH")).toBe(false);
	});

	it("measures and learns the match score in the background, and shares only weights", async () => {
		const person = userEvent.setup();
		server.withAccount("Steve", "a long password").signedInAs("Steve");
		renderApp("/admin/settings");

		const panel = within(
			await screen.findByRole("region", { name: "How sure a match is" }),
		);
		expect(panel.getByText(/1,200 books here have one/)).toBeInTheDocument();
		expect(panel.getByText("Ranking with: the hand-set weights.")).toBeInTheDocument();
		expect(panel.getAllByText("Not run yet.")).toHaveLength(2);
		expect(
			panel.getByText("Nothing learned here yet to export."),
		).toBeInTheDocument();

		await person.click(panel.getByRole("button", { name: "Learn from my library" }));
		expect(await panel.findByText("Waiting to start.")).toBeInTheDocument();
		expect(
			panel.getByRole("button", { name: "Learn from my library" }),
		).toBeDisabled();
		expect(panel.getByRole("button", { name: "Measure" })).toBeDisabled();

		const startedAt = new Date(Date.now() - 60_000).toISOString();
		server.scoring.learn = {
			state: "running",
			done: 312,
			total: 1000,
			estimateSeconds: 3600,
			startedAt,
		};
		expect(
			await panel.findByText(
				/312 of 1,000 books looked up, about \d+ min left\./,
				undefined,
				{ timeout: 5000 },
			),
		).toBeInTheDocument();

		server.scoring.learn = {
			state: "done",
			done: 1000,
			total: 1000,
			estimateSeconds: 3600,
			startedAt,
			finishedAt: new Date().toISOString(),
		};
		server.scoring.using = "learned";
		server.scoring.learned = {
			learnedAt: new Date().toISOString(),
			books: 1000,
			gotomeVersion: "0.19.0",
			languages: { de: 0.9 },
			providers: { dnb: 0.6 },
		};
		const variant = (name: string, right: number) => ({
			name,
			all: { name: "all", books: 200, right, sameWork: 0, edition: 20, wrong: 200 - right - 20, none: 0, failed: 0, ranks: {}, missing: 0 },
			scores: [],
			thresholds: [{ threshold: 0.95, taken: 40, right: 36, sameWork: 0, edition: 3, wrong: 1 }],
			calibration: [{ from: 0.9, to: 0.95, count: 40, right: 36, predicted: 0.93, found: 0.9 }],
		});
		server.scoring.learnReport = {
			books: 1200,
			sample: 1000,
			trainBooks: 800,
			testBooks: 200,
			candidates: 5000,
			right: 800,
			providers: ["dnb"],
			threshold: 0.95,
			logLossTrain: 0.2,
			logLossTest: 0.25,
			weights: [
				{ feature: "title", handSet: 0.55, learned: 3.21 },
				{ feature: "provider:dnb", learned: 0.4 },
			],
			handSet: variant("handSet", 100),
			learned: variant("learned", 140),
			languages: { de: 0.9 },
			providerShares: { dnb: 1 },
		};
		expect(
			await panel.findByText(
				/Learned on .* from 1,000 books\./,
				undefined,
				{ timeout: 5000 },
			),
		).toBeInTheDocument();
		expect(await panel.findByRole("cell", { name: "Title likeness" })).toBeInTheDocument();
		expect(panel.getByRole("cell", { name: "Source: dnb" })).toBeInTheDocument();
		expect(panel.getByRole("cell", { name: "3.21" })).toBeInTheDocument();
		expect(
			panel.getByRole("link", { name: "Export the weights" }),
		).toHaveAttribute("href", "/api/v1/metadata/scoring/export");

		const upload = panel.getByLabelText("Import weights", { selector: "input" });
		await person.upload(
			upload,
			new File([JSON.stringify({ featureVersion: 2 })], "weights.json", {
				type: "application/json",
			}),
		);
		expect(
			await panel.findByText(/of another version of the features/),
		).toBeInTheDocument();
		await person.upload(
			upload,
			new File([JSON.stringify({ featureVersion: 1 })], "weights.json", {
				type: "application/json",
			}),
		);
		expect(
			await panel.findByText(
				"Imported weights, learned from 800 books by GOtome 0.19.0.",
			),
		).toBeInTheDocument();
		await person.click(
			panel.getByRole("button", { name: "Forget the imported weights" }),
		);
		await waitFor(() =>
			expect(
				panel.queryByText(/Imported weights, learned from/),
			).not.toBeInTheDocument(),
		);
	}, 30_000);

	it("keeps an editor out", async () => {
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels");
		const { router } = renderApp("/admin/settings");

		expect(
			await screen.findByRole("heading", { name: "Novels" }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/");
		expect(
			screen.queryByRole("link", { name: "Settings" }),
		).not.toBeInTheDocument();
	});
});

describe("users", () => {
	it("lets an administrator add, promote and disable accounts, but not leave none", async () => {
		const person = userEvent.setup();
		server.withAccount("Steve", "a long password").signedInAs("Steve");
		renderApp("/");

		await person.click(await screen.findByRole("link", { name: "Users" }));
		const form = within(
			await screen.findByRole("region", { name: "Add a user" }),
		);
		await person.type(form.getByLabelText("User name"), "rita");
		await person.type(form.getByLabelText("Password"), "short");
		await person.click(form.getByRole("button", { name: "Add the user" }));
		expect(
			await form.findByText("A password has at least 8 characters."),
		).toBeInTheDocument();
		await person.clear(form.getByLabelText("Password"));
		await person.type(form.getByLabelText("Password"), "a long password");
		await person.click(form.getByRole("button", { name: "Add the user" }));

		const rita = within(await screen.findByRole("listitem", { name: "rita" }));
		expect(rita.getByRole("combobox", { name: "Role" })).toHaveValue("reader");
		await person.selectOptions(
			rita.getByRole("combobox", { name: "Role" }),
			"Editor",
		);
		await waitFor(() =>
			expect(server.accounts.get("rita")?.user.role).toBe("editor"),
		);
		await person.click(rita.getByRole("button", { name: "Disable" }));
		expect(await rita.findByText("Disabled")).toBeInTheDocument();
		expect(server.accounts.get("rita")?.disabled).toBe(true);

		await person.click(
			rita.getByRole("button", { name: "Set a new password" }),
		);
		await person.type(
			rita.getByLabelText("New password for rita"),
			"another long one",
		);
		await person.click(rita.getByRole("button", { name: "Save the password" }));
		await waitFor(() =>
			expect(server.accounts.get("rita")?.password).toBe("another long one"),
		);

		// The only administrator cannot step down.
		const steve = within(screen.getByRole("listitem", { name: "Steve" }));
		expect(steve.getByText("(you)")).toBeInTheDocument();
		await person.click(steve.getByRole("button", { name: "Disable" }));
		expect(await steve.findByRole("alert")).toHaveTextContent(
			"This is the last administrator",
		);
	});

	it("keeps editors out", async () => {
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels");
		const { router } = renderApp("/admin/users");
		expect(
			await screen.findByRole("heading", { name: "Novels" }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/");
		expect(
			screen.queryByRole("link", { name: "Users" }),
		).not.toBeInTheDocument();
	});
});

describe("webhooks", () => {
	it("adds a webhook, sends a test, edits it without showing its secret, and deletes it", async () => {
		const person = userEvent.setup();
		server.withAccount("Steve", "a long password").signedInAs("Steve");
		renderApp("/admin/webhooks");
		expect(
			await screen.findByRole("heading", { name: "Webhooks", level: 1 }),
		).toBeInTheDocument();
		expect(await screen.findByText("No webhooks yet.")).toBeInTheDocument();

		const form = within(screen.getByRole("region", { name: "Add a webhook" }));
		await person.type(form.getByLabelText("Name"), "Chat bridge");
		await person.type(form.getByLabelText("Address"), "not an address");
		await person.type(form.getByLabelText("Secret"), "short");
		await person.click(form.getByRole("button", { name: "Add webhook" }));
		expect(await form.findByText(/http or https address/)).toBeInTheDocument();
		expect(form.getByText(/secret of 16 to 200/)).toBeInTheDocument();

		await person.clear(form.getByLabelText("Address"));
		await person.type(form.getByLabelText("Address"), "https://chat.example.org/hook");
		await person.clear(form.getByLabelText("Secret"));
		await person.type(form.getByLabelText("Secret"), "0123456789abcdef-secret");
		await person.click(form.getByLabelText("scan.failed"));
		await person.click(form.getByRole("button", { name: "Add webhook" }));

		const hook = within(await screen.findByRole("listitem", { name: "Chat bridge" }));
		expect(hook.getByText("scan.failed")).toBeInTheDocument();
		expect(hook.getByText("Nothing sent yet")).toBeInTheDocument();
		expect(document.body.textContent).not.toContain("0123456789abcdef-secret");

		await person.click(hook.getByRole("button", { name: "Send test" }));
		expect(await hook.findByText(/A test event is on its way/)).toBeInTheDocument();
		await person.click(hook.getByRole("button", { name: "Deliveries" }));
		expect(await hook.findByText("webhook.test")).toBeInTheDocument();
		expect(hook.getByText("waiting")).toBeInTheDocument();

		await person.click(hook.getByRole("button", { name: "Edit" }));
		const edit = within(
			hook.getByRole("button", { name: "Save webhook" }).closest("form") as HTMLElement,
		);
		expect(edit.getByLabelText("Secret")).toHaveValue("");
		await person.click(edit.getByLabelText("Trusted address", { exact: false }));
		await person.click(edit.getByRole("button", { name: "Save webhook" }));
		await waitFor(() => expect(server.webhooks[0]?.trusted).toBe(true));
		expect(server.webhookSecrets.get(server.webhooks[0]?.id ?? "")).toBe(
			"0123456789abcdef-secret",
		);
		expect(await hook.findByText("trusted")).toBeInTheDocument();

		await person.click(hook.getByRole("button", { name: "Delete" }));
		await person.click(hook.getByRole("button", { name: "Yes, delete" }));
		expect(await screen.findByText("No webhooks yet.")).toBeInTheDocument();
	});

	it("keeps editors out and offers the entry to administrators only", async () => {
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels");
		const { router } = renderApp("/admin/webhooks");
		expect(
			await screen.findByRole("heading", { name: "Novels" }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/");
		expect(
			screen.queryByRole("link", { name: "Webhooks" }),
		).not.toBeInTheDocument();
	});
});

describe("profile", () => {
	it("switches the app to German and back, for this browser", async () => {
		const person = userEvent.setup();
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita");
		const first = renderApp("/profile");

		await person.selectOptions(
			await screen.findByLabelText(/The language GOtome speaks/),
			"de",
		);
		expect(
			await screen.findByRole("heading", { name: "Ihr Konto" }),
		).toBeInTheDocument();
		expect(document.documentElement.lang).toBe("de");
		expect(
			screen.getByRole("navigation", { name: "Hauptnavigation" }),
		).toContainElement(screen.getByRole("link", { name: "Alle E-Books" }));
		expect(
			screen.getByRole("navigation", { name: "Bereiche" }),
		).toContainElement(screen.getByRole("link", { name: "Bibliothek" }));

		first.unmount();
		renderApp("/profile");
		const choice = await screen.findByLabelText(/Die Sprache, in der GOtome/);
		expect(choice).toHaveValue("de");

		await person.selectOptions(choice, "browser");
		expect(
			await screen.findByRole("heading", { name: "Your account" }),
		).toBeInTheDocument();
		expect(document.documentElement.lang).toBe("en");
	});

	it("says the server's fixed sentences in German, and the others as they came", async () => {
		const person = userEvent.setup();
		server.withAccount("Steve", "a long password");
		setLocale("de");
		renderApp("/login");

		await person.type(await screen.findByLabelText("Benutzername"), "Steve");
		await person.type(screen.getByLabelText("Passwort"), "wrong");
		await person.click(screen.getByRole("button", { name: "Anmelden" }));
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Benutzername oder Passwort ist falsch.",
		);
	});

	it("links and unlinks an account at the identity provider", async () => {
		const person = userEvent.setup();
		const leaving = vi.spyOn(leave, "to").mockImplementation(() => {});
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita");
		server.signInMethods = { password: true, sso: { name: "Authentik" } };
		server.identities = [
			{
				id: "id-1",
				issuer: "https://auth.example",
				email: "rita@example.org",
				createdAt: "2026-10-01T10:00:00Z",
				lastUsedAt: "2026-10-05T10:00:00Z",
			},
		];
		renderApp("/profile?sso=linked");

		const sso = within(
			await screen.findByRole("region", { name: "Single sign-on" }),
		);
		expect(sso.getByRole("status")).toHaveTextContent(
			"Your account at the identity provider is linked.",
		);
		expect(await sso.findByText("rita@example.org")).toBeInTheDocument();
		await person.click(sso.getByRole("button", { name: "Unlink" }));
		expect(
			await sso.findByText(
				"No account at the identity provider is linked to yours.",
			),
		).toBeInTheDocument();

		await person.click(
			sso.getByRole("button", { name: "Link your Authentik account" }),
		);
		await waitFor(() =>
			expect(leaving).toHaveBeenCalledWith(
				"https://id.example/authorize?link=1",
			),
		);
	});

	it("adds an e-reader, shows its token once, and revokes it", async () => {
		const person = userEvent.setup();
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita");
		renderApp("/profile");
		const devices = within(
			await screen.findByRole("region", { name: "E-readers" }),
		);
		expect(
			devices.getByRole("link", { name: "Download the KOReader plugin" }),
		).toHaveAttribute("href", "/api/v1/koreader/plugin.zip");
		await person.type(devices.getByLabelText("Name of the device"), " ");
		await person.click(devices.getByRole("button", { name: "Add a device" }));
		expect(
			await devices.findByText("Give the device a name."),
		).toBeInTheDocument();

		await person.clear(devices.getByLabelText("Name of the device"));
		await person.type(devices.getByLabelText("Name of the device"), "Tolino");
		await person.click(
			devices.getByLabelText("Allow this device to upload books"),
		);
		await person.click(devices.getByRole("button", { name: "Add a device" }));
		await waitFor(() => expect(server.devices[0]?.canUpload).toBe(true));
		const created = await devices.findByRole("status");
		expect(created).toHaveTextContent("Tolino is added.");
		expect(created).toHaveTextContent(`${window.location.origin}/api/v1/opds`);
		expect(created).toHaveTextContent(
			"Server addresses, tried in this order",
		);
		expect(created).toHaveTextContent(
			"http://192.168.1.5:8080, https://books.example.org",
		);
		expect(created).toHaveTextContent("Rita");
		expect(created).toHaveTextContent("abcd-efgh-ijkm-npqr-stuv");
		expect(created).toHaveTextContent(
			`api_endpoint=${window.location.origin}/api/v1/kobo/abcd-efgh-ijkm-npqr-stuv`,
		);
		expect(await devices.findByText("Not used yet")).toBeInTheDocument();

		await person.click(devices.getByRole("button", { name: "Revoke Tolino" }));
		await waitFor(() => expect(server.devices).toHaveLength(0));
	});

	it("makes an API key with chosen scopes, shows it once, and revokes it", async () => {
		const person = userEvent.setup();
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita");
		renderApp("/profile");
		const keys = within(await screen.findByRole("region", { name: "API keys" }));

		await person.type(keys.getByLabelText("Name of the key"), "Home automation");
		await person.click(keys.getByLabelText("Read the library"));
		await person.click(keys.getByRole("button", { name: "Make a key" }));
		expect(await keys.findByText("Choose at least one scope.")).toBeInTheDocument();

		await person.click(keys.getByLabelText("Reading status, progress and shelves"));
		await person.click(keys.getByRole("button", { name: "Make a key" }));
		const created = await keys.findByRole("status");
		expect(created).toHaveTextContent("Home automation is made.");
		expect(created).toHaveTextContent(`gotome_${"x".repeat(43)}`);
		expect(await keys.findByText("Not used yet")).toBeInTheDocument();
		expect(server.apiKeys[0]?.scopes).toEqual(["progress"]);

		await person.click(
			keys.getByRole("button", { name: "Revoke the key Home automation" }),
		);
		await waitFor(() => expect(server.apiKeys).toHaveLength(0));
	});

	it("shows a device asking to be added with its code, and accepts or declines it", async () => {
		const person = userEvent.setup();
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita");
		const asked = {
			code: "4711",
			address: "192.0.2.7",
			createdAt: "2026-01-04T08:00:00Z",
			expiresAt: "2026-01-04T08:10:00Z",
		};
		server.deviceRequests = [
			{ id: "r-1", deviceName: "Tolino Shine 4", ...asked },
			{ id: "r-2", deviceName: "Unknown Kobo", ...asked, code: "0042" },
		];
		renderApp("/profile");
		const waiting = within(
			await screen.findByRole("list", { name: "Devices asking to be added" }),
		);
		const tolino = within(
			waiting.getByRole("listitem", {
				name: "Tolino Shine 4 asks to be added to your account.",
			}),
		);
		expect(tolino.getByText("4711")).toBeInTheDocument();
		expect(tolino.getByText(/From 192\.0\.2\.7/)).toBeInTheDocument();

		await person.click(
			within(
				waiting.getByRole("listitem", { name: /^Unknown Kobo/ }),
			).getByRole("button", { name: "Decline" }),
		);
		await waitFor(() =>
			expect(
				waiting.queryByRole("listitem", { name: /^Unknown Kobo/ }),
			).not.toBeInTheDocument(),
		);
		await person.click(tolino.getByRole("button", { name: "Accept" }));
		const devices = within(screen.getByRole("region", { name: "E-readers" }));
		expect(await devices.findByText("Tolino Shine 4")).toBeInTheDocument();
		expect(
			devices.queryByRole("list", { name: "Devices asking to be added" }),
		).not.toBeInTheDocument();
		expect(server.devices.map((d) => d.name)).toEqual(["Tolino Shine 4"]);
	});

	it("leaves single sign-on out of the profile where there is none", async () => {
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita");
		renderApp("/profile");
		expect(
			await screen.findByRole("heading", { name: "Your account", level: 1 }),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("region", { name: "Single sign-on" }),
		).not.toBeInTheDocument();
	});

	it("changes the password and signs out another browser", async () => {
		const person = userEvent.setup();
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita");
		renderApp("/");

		await person.click(
			within(await screen.findByRole("navigation", { name: "Main" })).getByRole(
				"link",
				{ name: "Profile" },
			),
		);
		expect(
			await screen.findByRole("heading", { name: "Your account", level: 1 }),
		).toBeInTheDocument();
		expect(screen.getByText("Signed in as Rita, Reader.")).toBeInTheDocument();

		const sessions = within(
			screen.getByRole("region", { name: "Where you are signed in" }),
		);
		expect(await sessions.findByText("Firefox on Linux")).toBeInTheDocument();
		expect(sessions.getByText("This browser")).toBeInTheDocument();
		await person.click(
			sessions.getByRole("button", { name: "Sign out Safari on iPhone" }),
		);
		await waitFor(() =>
			expect(sessions.queryByText("Safari on iPhone")).not.toBeInTheDocument(),
		);

		const password = within(screen.getByRole("region", { name: "Password" }));
		await person.type(
			password.getByLabelText("Current password"),
			"not it at all",
		);
		await person.type(
			password.getByLabelText("New password"),
			"a new long password",
		);
		await person.click(
			password.getByRole("button", { name: "Change the password" }),
		);
		expect(
			await password.findByText("That is not your current password."),
		).toBeInTheDocument();
		await person.clear(password.getByLabelText("Current password"));
		await person.type(
			password.getByLabelText("Current password"),
			"a long password",
		);
		await person.click(
			password.getByRole("button", { name: "Change the password" }),
		);
		expect(await password.findByRole("status")).toHaveTextContent(
			"Changed. Other devices are signed out.",
		);
		expect(server.accounts.get("rita")?.password).toBe("a new long password");
	});
});

describe("age ratings of accounts", () => {
	it("lets an administrator limit an account to books up to a rating", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Steve", "a long password")
			.withAccount("Edith", "a long password", "reader")
			.signedInAs("Steve");
		renderApp("/admin/users");

		const edith = within(
			await screen.findByRole("listitem", { name: "Edith" }),
		);
		expect(edith.getByLabelText("Books this account sees")).toHaveValue("");
		await person.selectOptions(
			edith.getByLabelText("Books this account sees"),
			"Up to age rating 12",
		);
		await person.click(edith.getByRole("button", { name: "Set the limit" }));
		await waitFor(() =>
			expect(server.accounts.get("edith")?.maxAgeRating).toBe(12),
		);
		const steve = within(
			await screen.findByRole("listitem", { name: "Steve" }),
		);
		expect(
			steve.queryByLabelText("Books this account sees"),
		).not.toBeInTheDocument();
	});
});

describe("quotas", () => {
	it("lets an administrator set a quota, which the uploader sees and meets", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Steve", "a long password")
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Steve")
			.withLibrary("Novels");
		const { unmount } = renderApp("/admin/users");

		const edith = within(
			await screen.findByRole("listitem", { name: "Edith" }),
		);
		expect(
			edith.getByText("Uploads take up 0 B; no limit."),
		).toBeInTheDocument();
		await person.type(edith.getByLabelText("Upload quota in GB"), "lots");
		await person.click(edith.getByRole("button", { name: "Set the quota" }));
		expect(
			edith.getByText("Give a number of gigabytes, or nothing for no limit."),
		).toBeInTheDocument();
		await person.clear(edith.getByLabelText("Upload quota in GB"));
		await person.type(edith.getByLabelText("Upload quota in GB"), "0,00001");
		await person.click(edith.getByRole("button", { name: "Set the quota" }));
		expect(
			await edith.findByText("Uploads take up 0 B of 10 KB."),
		).toBeInTheDocument();
		expect(server.accounts.get("edith")?.quotaBytes).toBe(10_000);
		unmount();

		server.signedInAs("Edith");
		renderApp("/upload");
		expect(
			await screen.findByText(
				"Your uploads take up 0 B of the 10 KB you may use.",
			),
		).toBeInTheDocument();
		await person.upload(screen.getByLabelText("Choose files"), [
			new File(["x".repeat(6000)], "Small.pdf"),
			new File(["y".repeat(6000)], "Second.pdf"),
		]);
		expect(
			await within(
				await screen.findByRole("listitem", { name: "Small.pdf" }),
			).findByText("Added."),
		).toBeInTheDocument();
		expect(
			await within(
				screen.getByRole("listitem", { name: "Second.pdf" }),
			).findByText("This file does not fit into your storage."),
		).toBeInTheDocument();
		expect(
			await screen.findByText(
				"Your uploads take up 6 KB of the 10 KB you may use.",
			),
		).toBeInTheDocument();
	});
});

describe("jobs", () => {
	const job = (id: number, overrides: Partial<Job>): Job => ({
		id,
		kind: "ingest.extract_file",
		state: "available",
		attempt: 0,
		maxAttempts: 3,
		createdAt: "2026-01-02T10:00:00Z",
		scheduledAt: "2026-01-02T10:00:00Z",
		...overrides,
	});

	it("lists jobs with their errors, and tries a failed one again", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels");
		server.jobs = [
			job(3, {
				kind: "ingest.scan_library",
				libraryName: "Novels",
				state: "discarded",
				attempt: 1,
				maxAttempts: 5,
				lastError: "the library's folder cannot be read",
			}),
			job(2, {
				filePath: "Emma.epub",
				bookId: "book-1",
				state: "running",
				attempt: 1,
			}),
			job(1, { kind: "auth.sweep_sessions", state: "completed", attempt: 1 }),
			job(4, { kind: "kosync.hash_files", state: "completed", attempt: 1 }),
		];
		renderApp("/");

		await person.click(await screen.findByRole("link", { name: "Jobs" }));
		const list = within(await screen.findByRole("list", { name: "Jobs" }));
		const scan = within(list.getByRole("listitem", { name: "Scan Novels" }));
		expect(scan.getByText("Failed")).toBeInTheDocument();
		expect(
			scan.getByText("the library's folder cannot be read"),
		).toBeInTheDocument();
		expect(list.getByRole("link", { name: "Read Emma.epub" })).toHaveAttribute(
			"href",
			"/books/book-1",
		);
		expect(
			list.getByRole("listitem", { name: "Clear away old sessions" }),
		).toHaveTextContent("Done");

		expect(
			list.getByRole("listitem", {
				name: "Work out the checksums KOReader matches books by",
			}),
		).toBeInTheDocument();

		await person.click(
			scan.getByRole("button", { name: "Try again: Scan Novels" }),
		);
		expect(await scan.findByText("Waiting")).toBeInTheDocument();
		await person.click(
			list.getByRole("button", { name: "Cancel: Read Emma.epub" }),
		);
		await waitFor(() => expect(server.jobs[1]?.state).toBe("cancelled"));
	});

	it("shows a file that could not be read, and reads it again", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Edith", "a long password", "editor")
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Edith")
			.withLibrary("Novels", { filesFailed: 1 })
			.withBook("Broken", {
				files: [
					{
						id: "file-9",
						kind: "ebook",
						format: "epub",
						name: "Broken.epub",
						size: 10,
						missing: false,
						drm: false,
						extractState: "failed",
						extractError: "not a zip file",
					},
				],
			});
		const { unmount } = renderApp("/");

		const status = await screen.findByText("Files that could not be read: 1.");
		expect(status).toBeInTheDocument();
		await person.click(screen.getByRole("button", { name: "Read them again" }));
		await waitFor(() => expect(server.reread).toContain("lib-1"));

		await person.click(await inBooks().findByRole("link", { name: /^Broken/ }));
		expect(
			await screen.findByText("Could not be read: not a zip file"),
		).toBeInTheDocument();
		await person.click(
			screen.getByRole("button", { name: "Read Broken.epub again" }),
		);
		await waitFor(() => expect(server.reread).toContain("file-9"));
		// The page asks for the book until the file is read: a second
		// failure shows as the first did.
		expect(await screen.findByText(/Not read yet/)).toBeInTheDocument();
		const file = server.books[0]?.files[0];
		if (file) {
			file.extractState = "failed";
			file.extractError = "still not a zip file";
		}
		expect(
			await screen.findByText(
				"Could not be read: still not a zip file",
				{},
				{ timeout: 5000 },
			),
		).toBeInTheDocument();
		unmount();

		server.signedInAs("Rita");
		const { router } = renderApp("/jobs");
		expect(
			await screen.findByRole("heading", { name: "Library", level: 1 }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/");
		expect(
			screen.queryByRole("link", { name: "Jobs" }),
		).not.toBeInTheDocument();
	}, 15_000);
});

describe("editing a book", () => {
	function withBook() {
		server
			.withAccount("Edith", "a long password", "editor")
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Emma", {
				contributors: [{ name: "Jane Austen", role: "author" }],
				language: "en",
				tags: ["Fiction"],
				identifiers: [{ type: "isbn", value: "9780141439587", fromFile: true }],
				fields: {
					title: { source: "file", detail: "epub", locked: false },
					language: { source: "file", detail: "epub", locked: false },
				},
			})
			.withBook("Persuasion", {
				contributors: [{ name: "Jane Austenová", role: "translator" }],
			});
	}
	const edits = () =>
		server.requests.filter((r) => r.method === "PATCH").map((r) => r.body);

	it("sends what was changed, which is then locked and set by hand", async () => {
		const person = userEvent.setup();
		withBook();
		const { router } = renderApp("/books/book-1");
		await person.click(
			await screen.findByRole("link", { name: "Edit details" }),
		);

		const title = await screen.findByRole("textbox", { name: "Title" });
		expect(title).toHaveAccessibleDescription("From the EPUB file");
		expect(
			screen.getByRole("checkbox", { name: "Lock Title" }),
		).not.toBeChecked();
		expect(
			screen.getByText("ISBN 9780141439587, from a file of the book"),
		).toBeInTheDocument();

		await person.clear(title);
		await person.type(title, "Emma (Annotated)");
		expect(screen.getByRole("checkbox", { name: "Lock Title" })).toBeChecked();
		await person.type(
			screen.getByRole("combobox", { name: "New tag" }),
			"Classics{Enter}",
		);
		await person.click(screen.getByRole("button", { name: "Add a person" }));
		await person.type(
			screen.getByRole("combobox", { name: "Name of person 2" }),
			"Fiona Stanhope",
		);
		await person.selectOptions(
			screen.getByRole("combobox", { name: "Role of person 2" }),
			"Editor",
		);
		// Unlocked without being changed.
		await person.click(screen.getByRole("checkbox", { name: "Lock Language" }));
		await person.click(screen.getByRole("checkbox", { name: "Lock Language" }));
		await person.click(screen.getByRole("button", { name: "Save" }));

		expect(
			await screen.findByRole("heading", {
				name: "Emma (Annotated)",
				level: 1,
			}),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/books/book-1");
		expect(edits()).toEqual([
			{
				title: "Emma (Annotated)",
				contributors: [
					{ name: "Jane Austen", role: "author" },
					{ name: "Fiona Stanhope", role: "editor" },
				],
				tags: ["Fiction", "Classics"],
			},
		]);

		await person.click(screen.getByRole("link", { name: "Edit details" }));
		expect(
			await screen.findByRole("textbox", { name: "Title" }),
		).toHaveAccessibleDescription("Set by hand");
		expect(screen.getByRole("checkbox", { name: "Lock Title" })).toBeChecked();
		await person.click(screen.getByRole("checkbox", { name: "Lock Title" }));
		await person.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(edits()).toHaveLength(2));
		expect(edits()[1]).toEqual({ locks: { title: false } });
	});

	it("rates a book by age and takes the rating off again", async () => {
		const person = userEvent.setup();
		withBook();
		const { unmount } = renderApp("/books/book-1/edit");
		const rating = await screen.findByRole("combobox", { name: "Age rating" });
		expect(rating).toHaveValue("");
		await person.selectOptions(rating, "From 16");
		await person.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(edits()).toHaveLength(1));
		expect(edits()[0]).toEqual({ ageRating: 16 });
		expect(server.books[0]?.ageRating).toBe(16);
		unmount();

		renderApp("/books/book-1/edit");
		const again = await screen.findByRole("combobox", { name: "Age rating" });
		await waitFor(() => expect(again).toHaveValue("16"));
		expect(screen.getByRole("checkbox", { name: "Lock Age rating" })).toBeChecked();
		await person.selectOptions(again, "Unrated");
		await person.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(edits()).toHaveLength(2));
		expect(edits()[1]).toEqual({ ageRating: -1 });
	});

	it("offers names already in use and shows the server's word at its field", async () => {
		const person = userEvent.setup();
		withBook();
		renderApp("/books/book-1/edit");
		const name = await screen.findByRole("combobox", {
			name: "Name of person 1",
		});
		await person.clear(name);
		await person.type(name, "aus");
		await waitFor(() => {
			const options = [
				...(document
					.getElementById(name.getAttribute("list") ?? "")
					?.querySelectorAll("option") ?? []),
			];
			expect(options.map((o) => o.value)).toEqual([
				"Jane Austen",
				"Jane Austenová",
			]);
		});

		const language = screen.getByRole("textbox", { name: "Language" });
		await person.clear(language);
		await person.type(language, "not a language");
		await person.click(screen.getByRole("button", { name: "Save" }));
		expect(
			await screen.findByText("Give a language code such as en, de or pt-BR."),
		).toBeInTheDocument();
		expect(language).toHaveAttribute("aria-invalid", "true");
	});

	it("keeps readers out", async () => {
		withBook();
		server.signedInAs("Rita");
		const { router } = renderApp("/books/book-1/edit");
		expect(
			await screen.findByRole("heading", { name: "Library", level: 1 }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/");
		await router.navigate({
			to: "/books/$bookId",
			params: { bookId: "book-1" },
		});
		expect(
			await screen.findByRole("heading", { name: "Emma", level: 1 }),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("link", { name: "Edit details" }),
		).not.toBeInTheDocument();
	});
});

describe("finding details online", () => {
	it("compares a result with the book, ticks what is worth taking, and takes the ticked fields", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Emma (my copy)", {
				contributors: [{ name: "Jane Austen", role: "author" }],
				identifiers: [
					{ type: "isbn", value: "9780141439587", fromFile: false },
				],
				fields: { title: { source: "manual", locked: true } },
			});
		server.candidates["book-1"] = {
			candidates: [
				{
					provider: "openlibrary",
					id: "OL1M",
					score: 1,
					title: "Emma",
					publisher: "Penguin",
					published: "2003",
					description: "A comedy of manners.",
					contributors: [{ name: "Jane Austen", role: "author" }],
					tags: [],
					identifiers: [
						{ type: "isbn", value: "9780141439587" },
						{ type: "openlibrary", value: "OL1M" },
					],
					fields: {
						title: { suggested: false, reason: "locked" },
						publisher: { suggested: true, reason: "sameEdition" },
						published: { suggested: true, reason: "empty" },
						description: { suggested: false, reason: "language" },
						contributors: { suggested: false, reason: "file" },
						identifiers: { suggested: true, reason: "adds" },
					},
				},
				{
					provider: "openlibrary",
					id: "OL2W",
					score: 0.4,
					title: "Emma: A Play",
					contributors: [],
					tags: [],
					identifiers: [],
				},
			],
			failures: [
				{ provider: "google", message: "It asks to be asked again later." },
			],
		};
		const { router } = renderApp("/books/book-1");
		await person.click(
			await screen.findByRole("link", { name: "Find details online" }),
		);

		expect(
			await screen.findByText(
				"google did not answer: It asks to be asked again later.",
			),
		).toBeInTheDocument();
		const results = screen.getByRole("list", {
			name: "What the sources found",
		});
		expect(within(results).getByText("Same ISBN")).toBeInTheDocument();
		expect(within(results).getByText("40% match")).toBeInTheDocument();
		await person.click(
			within(results).getAllByRole("button")[0] as HTMLElement,
		);

		const take = (field: string) =>
			screen.getByRole("checkbox", { name: `Take ${field}` });
		expect(take("Title")).toBeDisabled();
		expect(take("Publisher")).toBeChecked();
		expect(screen.getByText("Same edition")).toBeInTheDocument();
		expect(take("Description")).not.toBeChecked();
		expect(screen.getByText("Other language")).toBeInTheDocument();
		await person.click(take("Description"));
		await person.click(
			screen.getByRole("button", { name: "Take what is ticked" }),
		);

		expect(await screen.findByText("Penguin")).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/books/book-1");
		expect(
			server.requests.find((r) => r.path.endsWith("/candidates/apply"))?.body,
		).toEqual({
			provider: "openlibrary",
			publisher: "Penguin",
			published: "2003",
			description: "A comedy of manners.",
			identifiers: [
				{ type: "isbn", value: "9780141439587" },
				{ type: "openlibrary", value: "OL1M" },
			],
		});
		expect(
			screen.getByRole("heading", { name: "Emma (my copy)", level: 1 }),
		).toBeInTheDocument();
	});
});

describe("reviewing matches", () => {
	it("takes and rejects matches from the keyboard", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Emma", {
				contributors: [{ name: "Emma Holloway", role: "author" }],
			})
			.withBook("Persuasion");
		const match = (matchId: string, title: string, publisher: string) => ({
			matchId,
			provider: "openlibrary",
			id: matchId,
			score: 0.6,
			title,
			publisher,
			contributors: [{ name: "Jane Austen", role: "author" as const }],
			tags: [],
			identifiers: [],
			fields: {
				publisher: { suggested: true, reason: "empty" as const },
				contributors: { suggested: false, reason: "file" as const },
			},
		});
		server.review = [
			{
				book: server.books[0] as BookDetail,
				matches: [
					match("m1", "Emma", "Penguin"),
					match("m2", "Emma", "John Murray"),
				],
			},
			{
				book: server.books[1] as BookDetail,
				matches: [match("m3", "Persuasion", "Penguin")],
			},
		];
		renderApp("/");
		await person.click(await screen.findByRole("link", { name: "Review" }));

		expect(await screen.findByText("2 books wait.")).toBeInTheDocument();
		expect(
			screen.getByRole("heading", { name: "Emma", level: 2 }),
		).toBeInTheDocument();
		await person.keyboard("2");
		expect(screen.getByRole("button", { name: /^2\. Emma/ })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		expect(
			screen.getByRole("checkbox", { name: "Take Publisher" }),
		).toBeChecked();
		expect(
			screen.getByRole("checkbox", { name: "Take People" }),
		).not.toBeChecked();
		expect(
			screen.getByText("Would replace what the file says"),
		).toBeInTheDocument();
		await person.keyboard("a");

		expect(
			await screen.findByRole("heading", { name: "Persuasion", level: 2 }),
		).toBeInTheDocument();
		expect(
			server.requests.find((r) => r.path === "/matches/m2/accept")?.body,
		).toMatchObject({ publisher: "John Murray" });
		expect(
			server.requests.find((r) => r.path === "/matches/m2/accept")?.body,
		).not.toHaveProperty("provider");
		expect(
			server.requests.find((r) => r.path === "/matches/m2/accept")?.body,
		).not.toHaveProperty("contributors");
		await person.keyboard("r");
		expect(
			await screen.findByText("Nothing waits for review."),
		).toBeInTheDocument();
		expect(server.requests.some((r) => r.path === "/matches/m3/reject")).toBe(
			true,
		);
		expect(server.books[0]?.publisher).toBe("John Murray");
	});


	it("lays every field of the book beside the match's and marks how each stands", async () => {
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Emma", {
				publisher: "Penguin",
				published: "2003",
				pageCount: 400,
				contributors: [{ name: "Jane Austen", role: "author" }],
			});
		server.review = [
			{
				book: server.books[0] as BookDetail,
				matches: [
					{
						matchId: "m1",
						provider: "openlibrary",
						id: "m1",
						score: 0.9,
						title: "Emma",
						publisher: "Penguin",
						published: "2010",
						contributors: [{ name: "Jane Austen", role: "author" as const }],
						tags: [],
						identifiers: [],
						fields: { published: { suggested: true, reason: "sameEdition" } },
					},
				],
			},
		];
		renderApp("/review");
		await screen.findByText("1 books wait.");

		const row = (field: string) =>
			screen.getByText(field, { selector: "span" }).closest("tr") as HTMLElement;
		expect(row("Title")).toHaveAttribute("data-standing", "same");
		expect(row("Publisher")).toHaveAttribute("data-standing", "same");
		expect(row("Published")).toHaveAttribute("data-standing", "differs");
		expect(row("Pages")).toHaveAttribute("data-standing", "theirsEmpty");
		expect(row("Subtitle")).toHaveAttribute("data-standing", "bothEmpty");
		expect(within(row("Subtitle")).getAllByText("empty")).toHaveLength(2);
		expect(
			within(row("Published")).getByRole("checkbox", { name: "Take Published" }),
		).toBeChecked();
		expect(
			screen.queryByRole("checkbox", { name: "Take Title" }),
		).not.toBeInTheDocument();
	});

	function withPanelBook() {
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Emma", {
				description: "A young woman who meddles in the loves of her friends.",
				tags: ["Regency"],
				contributors: [{ name: "Jane Austen", role: "author" }],
				files: [
					{
						id: "file-1",
						kind: "ebook",
						format: "epub",
						name: "Emma.epub",
						size: 200_000,
						missing: false,
						drm: false,
						extractState: "done",
					},
				],
			});
		server.review = [
			{
				book: server.books[0] as BookDetail,
				matches: [
					{
						matchId: "m1",
						provider: "openlibrary",
						id: "m1",
						score: 0.6,
						title: "Emma",
						publisher: "Penguin",
						contributors: [{ name: "Jane Austen", role: "author" as const }],
						tags: [],
						identifiers: [],
						fields: {},
					},
				],
			},
		];
	}

	it("shows the book beside the list, with a look inside that saves no place", async () => {
		const person = userEvent.setup();
		withPanelBook();
		const { router } = renderApp("/review");
		await person.click(await screen.findByRole("button", { name: "Emma" }));

		const panel = await screen.findByRole("dialog", { name: "Emma" });
		expect(router.state.location.search).toEqual({ book: "book-1" });
		expect(
			within(panel).getByText(/meddles in the loves of her friends/),
		).toBeInTheDocument();
		expect(within(panel).getByText("Emma.epub")).toBeInTheDocument();
		expect(within(panel).getByText("Regency")).toBeInTheDocument();
		expect(
			within(panel).getByRole("link", { name: "Open the book page" }),
		).toHaveAttribute("href", "/books/book-1");

		await person.click(within(panel).getByRole("button", { name: "Look inside" }));
		expect(
			await screen.findByText("Preview: your place is not saved"),
		).toBeInTheDocument();
		await waitFor(() => expect(ebook.opened).toHaveLength(1));
		await person.click(await screen.findByRole("button", { name: "Page right" }));
		await new Promise((r) => setTimeout(r, 900));
		expect(
			server.requests.filter((r) => r.path.includes("/progress")),
		).toEqual([]);

		await person.keyboard("{Escape}");
		expect(
			await screen.findByRole("dialog", { name: "Emma" }),
		).toBeInTheDocument();
		await person.keyboard("{Escape}");
		await waitFor(() =>
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
		);
		expect(router.state.location.search).toEqual({});
	});

	it("keeps the book beside the list on a wide window and closes it with Escape", async () => {
		const person = userEvent.setup();
		vi.stubGlobal("matchMedia", (query: string) => ({
			matches: true,
			media: query,
			addEventListener: () => {},
			removeEventListener: () => {},
		}));
		withPanelBook();
		renderApp("/review?book=book-1");
		const panel = await screen.findByRole("complementary", {
			name: "Emma, details",
		});
		expect(within(panel).getByText("Open the book page")).toBeInTheDocument();
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		await person.keyboard("{Escape}");
		await waitFor(() =>
			expect(
				screen.queryByRole("complementary", { name: "Emma, details" }),
			).not.toBeInTheDocument(),
		);
	});

	it("keeps readers out", async () => {
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita");
		const { router } = renderApp("/review");
		expect(
			await screen.findByRole("heading", { name: "Library", level: 1 }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/");
		expect(
			screen.queryByRole("link", { name: "Review" }),
		).not.toBeInTheDocument();
	});
});

describe("changing many books", () => {
	function withShelf() {
		server
			.withAccount("Edith", "a long password", "editor")
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Marl", { series: "Saltmoo", tags: ["Fantasy"] })
			.withBook("Ewald", {
				series: "Saltmoo",
				fields: { series: { source: "manual", locked: true } },
			})
			.withBook("Emma");
	}
	const bulkRequests = () =>
		server.requests.filter((r) => r.path === "/books/bulk").map((r) => r.body);

	it("edits every book that matches the filter, and reports the locked ones", async () => {
		const person = userEvent.setup();
		withShelf();
		const { router } = renderApp("/?series=saltmoo");
		await person.click(
			await screen.findByRole("button", { name: "Select books" }),
		);
		await person.click(
			screen.getByRole("button", { name: "Select every book that matches" }),
		);
		expect(
			screen.getByText("Every book that matches is selected"),
		).toBeInTheDocument();
		expect(
			await screen.findByRole("checkbox", { name: "Select Marl" }),
		).toBeChecked();

		await person.click(screen.getByRole("button", { name: "Edit" }));
		await person.click(
			screen.getByRole("button", { name: "Change the books" }),
		);
		expect(screen.getByRole("alert")).toHaveTextContent(
			"Choose at least one field to change.",
		);
		await person.selectOptions(
			screen.getByRole("combobox", { name: "What to do with Series" }),
			"Set to",
		);
		await person.type(
			screen.getByRole("textbox", { name: "Value for Series" }),
			"Saltmoor",
		);
		await person.selectOptions(
			screen.getByRole("combobox", { name: "What to do with Tags" }),
			"Add",
		);
		await person.type(
			screen.getByRole("textbox", { name: "Value for Tags" }),
			"Humour, Satire,",
		);
		await person.click(
			screen.getByRole("button", { name: "Change the books" }),
		);

		expect(
			await screen.findByRole("heading", {
				name: "Editing many books",
				level: 1,
			}),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/bulk/bulk-1");
		expect(bulkRequests()).toEqual([
			{
				library: "lib-1",
				filter: JSON.stringify({
					all: [{ field: "series", op: "in", values: ["saltmoo"] }],
				}),
				action: "edit",
				change: { series: "Saltmoor", addTags: ["Humour", "Satire"] },
			},
		]);
		expect(screen.getByText("2 of 2 books done.")).toBeInTheDocument();
		const eric = screen
			.getByRole("link", { name: "Ewald" })
			.closest("li") as HTMLElement;
		expect(
			within(eric).getByText("Locked, left as it was: Series"),
		).toBeInTheDocument();
		expect(within(eric).getByText("Changed")).toBeInTheDocument();
		expect(server.books[0]?.series).toBe("Saltmoor");
		expect(server.books[1]?.series).toBe("Saltmoo");
		expect(server.books[2]?.tags).toEqual([]);

		await person.click(screen.getByRole("button", { name: "Changed: 2" }));
		expect(
			within(screen.getByRole("main")).getAllByRole("listitem"),
		).toHaveLength(2);
	});

	it("looks up the books ticked", async () => {
		const person = userEvent.setup();
		withShelf();
		renderApp("/");
		await person.click(
			await screen.findByRole("button", { name: "Select books" }),
		);
		await person.click(
			await screen.findByRole("checkbox", { name: "Select Emma" }),
		);
		await person.click(screen.getByRole("checkbox", { name: "Select Marl" }));
		await person.click(screen.getByRole("checkbox", { name: "Select Marl" }));
		expect(screen.getByText("1 selected")).toBeInTheDocument();
		await person.click(screen.getByRole("button", { name: "Fetch details" }));

		expect(
			await screen.findByRole("heading", {
				name: "Fetching details for many books",
				level: 1,
			}),
		).toBeInTheDocument();
		expect(bulkRequests()).toEqual([{ books: ["book-3"], action: "fetch" }]);
	});

	it("lets a reader set their status on many books, but not edit them", async () => {
		const person = userEvent.setup();
		withShelf();
		server.signedInAs("Rita");
		renderApp("/");
		await person.click(
			await screen.findByRole("button", { name: "Select books" }),
		);
		await person.click(
			screen.getByRole("button", { name: "Select every book that matches" }),
		);
		expect(
			screen.queryByRole("button", { name: "Edit" }),
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Fetch details" }),
		).not.toBeInTheDocument();
		await person.selectOptions(
			screen.getByRole("combobox", { name: "Set my status" }),
			"Want to read",
		);

		expect(
			await screen.findByText("Status set on 3 books."),
		).toBeInTheDocument();
		expect(
			server.requests.find((r) => r.path === "/books/reading")?.body,
		).toEqual({ library: "lib-1", status: "wishlist" });
		expect(server.books.map((b) => b.reading.status)).toEqual([
			"wishlist",
			"wishlist",
			"wishlist",
		]);
	});
});

describe("reading state", () => {
	it("sets status and rating on a book, shows them in the list and filters by them", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Emma")
			.withBook("Persuasion");
		const { router } = renderApp("/books/book-1");

		await person.selectOptions(
			await screen.findByRole("combobox", { name: "Your status" }),
			"Reading",
		);
		await waitFor(() =>
			expect(server.books[0]?.reading.status).toBe("reading"),
		);
		await person.click(screen.getByRole("button", { name: "4 of 5 stars" }));
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: "4 of 5 stars" }),
			).toHaveAttribute("aria-pressed", "true"),
		);
		expect(
			server.requests.filter((r) => r.method === "PUT").map((r) => r.body),
		).toEqual([{ status: "reading" }, { rating: 4 }]);
		// The same star again takes the rating away.
		await person.click(screen.getByRole("button", { name: "4 of 5 stars" }));
		await waitFor(() =>
			expect(server.books[0]?.reading.rating).toBeUndefined(),
		);
		await person.click(screen.getByRole("button", { name: "5 of 5 stars" }));

		await person.click(
			screen.getByRole("link", { name: "Back to the library" }),
		);
		const emma = (await inBooks().findByRole("link", { name: /^Emma/ }))
			.parentElement as HTMLElement;
		expect(within(emma).getByText("Reading")).toBeInTheDocument();
		expect(
			within(emma).getByRole("img", { name: "5 of 5 stars" }),
		).toBeInTheDocument();

		const filters = within(
			screen.getByRole("complementary", { name: "Filters" }),
		);
		expect(
			await filters.findByRole("checkbox", { name: "5 of 5 stars (1)" }),
		).toBeInTheDocument();
		await person.click(
			await filters.findByRole("checkbox", { name: "Unread (1)" }),
		);
		await waitFor(() =>
			expect(
				screen.queryByRole("link", { name: /^Emma/ }),
			).not.toBeInTheDocument(),
		);
		expect(
			screen.getByRole("link", { name: /^Persuasion/ }),
		).toBeInTheDocument();
		expect(router.state.location.search).toMatchObject({ status: ["unread"] });
	});
});

describe("reading progress", () => {
	it("shows how far the person read and listened, and how often to the end", async () => {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Emma");
		const at = { clientId: "phone", updatedAt: "2026-01-02T00:00:00Z" };
		server.progress["book-1"] = {
			ebook: {
				...at,
				locator: "epubcfi(/6/8)",
				fraction: 0.42,
				chapter: "Volume II",
			},
			audio: {
				...at,
				locator: "5400000",
				fraction: 0.8,
				positionMs: 5_400_000,
			},
			finishes: 2,
		};
		renderApp("/books/book-1");
		expect(await screen.findByText("Read 42% · Volume II")).toBeInTheDocument();
		expect(screen.getByText(/^Listened to 80%, at /)).toBeInTheDocument();
		expect(screen.getByText("Read to the end 2 times")).toBeInTheDocument();
	});
});

describe("continuing in the other medium", () => {
	const epub = (id: string) => ({
		id,
		kind: "ebook",
		format: "epub",
		name: "Emma.epub",
		size: 1_000_000,
		missing: false,
		drm: false,
		extractState: "done",
	});
	const mp3 = {
		id: "file-a",
		kind: "audio",
		format: "mp3",
		name: "Emma 1.mp3",
		size: 1_000_000,
		missing: false,
		drm: false,
		extractState: "done",
	};

	function withBothMedia() {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Emma", { files: [epub("file-e"), mp3] });
	}

	it("offers the audiobook where the text is further, and opens the player there", async () => {
		const person = userEvent.setup();
		withBothMedia();
		server.continuations["book-1"] = {
			audio: { fraction: 0.5, positionMs: 8_045_000, chapter: "Chapter 12", refined: true },
		};
		const { router } = renderApp("/books/book-1");
		const link = await screen.findByRole("link", {
			name: "Continue in the audiobook at 2:14:05",
		});
		await person.click(link);
		expect(router.state.location.pathname).toBe("/books/book-1/listen");
	});

	it("offers the text where the audiobook is further, at its chapter, and opens the reader there", async () => {
		const person = userEvent.setup();
		withBothMedia();
		server.continuations["book-1"] = {
			ebook: { fraction: 0.4, fileId: "file-e", chapter: "Chapter 12", refined: true },
		};
		const { router } = renderApp("/books/book-1");
		await person.click(
			await screen.findByRole("link", { name: "Continue reading at Chapter 12" }),
		);
		expect(router.state.location.pathname).toBe("/books/book-1/read/file-e");
		expect(router.state.location.search).toMatchObject({ fraction: 0.4 });
	});

	it("says a share of the book where no chapters were matched, and offers nothing when neither is behind", async () => {
		withBothMedia();
		server.continuations["book-1"] = {
			ebook: { fraction: 0.426, fileId: "file-e", refined: false },
		};
		const { unmount } = renderApp("/books/book-1");
		expect(
			await screen.findByRole("link", { name: "Continue reading at 43%" }),
		).toBeInTheDocument();
		unmount();
		server.continuations["book-1"] = {};
		renderApp("/books/book-1");
		await screen.findByRole("heading", { name: "Emma" });
		expect(screen.queryByRole("link", { name: /^Continue / })).not.toBeInTheDocument();
	});
});

describe("the PDF reader", () => {
	function withPdf() {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Emma", {
				files: [
					{
						id: "file-1",
						kind: "ebook",
						format: "pdf",
						name: "Emma.pdf",
						size: 2_000_000,
						missing: false,
						drm: false,
						extractState: "done",
					},
				],
			});
	}
	const page = () => screen.getByRole("textbox", { name: "Page number" });
	const saves = () =>
		server.requests
			.filter((r) => r.method === "PUT" && r.path.includes("/progress/"))
			.map((r) => r.body);

	it("opens where the person left off and keeps the page they turn to", async () => {
		const person = userEvent.setup();
		withPdf();
		server.progress["book-1"] = {
			ebook: {
				fileId: "file-1",
				locator: "page:4",
				fraction: 0.4,
				page: 4,
				clientId: "phone",
				updatedAt: "2026-01-02T00:00:00Z",
			},
			finishes: 0,
		};
		const { router } = renderApp("/books/book-1");
		await person.click(
			await screen.findByRole("link", { name: "Read Emma.pdf" }),
		);
		expect(router.state.location.pathname).toBe("/books/book-1/read/file-1");
		expect(
			await screen.findByRole("figure", { name: "Page 4 of Emma" }),
		).toBeInTheDocument();
		expect(page()).toHaveValue("4");
		expect(screen.getByText("of 10")).toBeInTheDocument();

		await person.click(screen.getByRole("button", { name: "Next page" }));
		await waitFor(() => expect(saves()).toHaveLength(1));
		expect(saves()[0]).toMatchObject({
			fileId: "file-1",
			locator: "page:5",
			page: 5,
			fraction: 0.5,
			basedOn: "2026-01-02T00:00:00Z",
		});

		await person.keyboard("{End}");
		expect(page()).toHaveValue("10");
		await person.clear(page());
		await person.type(page(), "2{Enter}");
		expect(
			screen.getByRole("figure", { name: "Page 2 of Emma" }),
		).toBeInTheDocument();

		await person.click(screen.getByRole("button", { name: "Contents" }));
		const contents = within(
			screen.getByRole("navigation", { name: "Contents" }),
		);
		await person.click(
			await contents.findByRole("button", { name: "Chapter Two" }),
		);
		expect(page()).toHaveValue("6");
		expect(contents.getByText("Nowhere")).toBeInTheDocument();
		expect(
			contents.queryByRole("button", { name: "Nowhere" }),
		).not.toBeInTheDocument();

		await person.click(screen.getByRole("button", { name: "Zoom in" }));
		expect(screen.getByRole("button", { name: "125%" })).toBeInTheDocument();
		await waitFor(() =>
			expect(saves().at(-1)).toMatchObject({ locator: "page:6" }),
		);
	});

	it("offers the further place another device saved", async () => {
		const person = userEvent.setup();
		withPdf();
		server.furtherProgress = {
			fileId: "file-1",
			locator: "page:8",
			fraction: 0.8,
			page: 8,
			clientId: "tablet",
			updatedAt: "2026-01-02T10:00:00Z",
		};
		renderApp("/books/book-1/read/file-1");
		expect(
			await screen.findByRole("figure", { name: "Page 1 of Emma" }),
		).toBeInTheDocument();
		await person.click(screen.getByRole("button", { name: "Next page" }));

		expect(
			await screen.findByText("Another device is further on, at page 8."),
		).toBeInTheDocument();
		await person.click(screen.getByRole("button", { name: "Go there" }));
		expect(page()).toHaveValue("8");

		await person.click(screen.getByRole("button", { name: "Previous page" }));
		expect(
			await screen.findByText("Another device is further on, at page 8."),
		).toBeInTheDocument();
		await person.click(screen.getByRole("button", { name: "Stay here" }));
		await waitFor(() =>
			expect(saves().at(-1)).toMatchObject({ locator: "page:7", force: true }),
		);
		expect(saves().at(-2)).toMatchObject({
			locator: "page:7",
			basedOn: "2026-01-02T10:00:00Z",
		});
	});
	it("is read from the keyboard: pages, zoom, page number, contents and search", async () => {
		const person = userEvent.setup();
		withPdf();
		renderApp("/books/book-1/read/file-1");
		expect(
			await screen.findByRole("figure", { name: "Page 1 of Emma" }),
		).toBeInTheDocument();

		await person.keyboard(" ");
		expect(page()).toHaveValue("2");
		await person.keyboard("{PageDown}{ArrowRight}");
		expect(page()).toHaveValue("4");
		await person.keyboard("{Shift>} {/Shift}{ArrowLeft}");
		expect(page()).toHaveValue("2");
		await person.keyboard("+");
		expect(screen.getByRole("button", { name: "125%" })).toBeInTheDocument();
		await person.keyboard("0");
		expect(
			screen.getByRole("button", { name: "Fit width" }),
		).toBeInTheDocument();

		await person.keyboard("g");
		expect(page()).toHaveFocus();
		await person.keyboard("7{Enter}");
		expect(
			screen.getByRole("figure", { name: "Page 7 of Emma" }),
		).toBeInTheDocument();
		page().blur();

		await person.keyboard("c");
		const contents = screen.getByRole("button", { name: "Contents" });
		expect(contents).toHaveAttribute("aria-expanded", "true");
		expect(
			await screen.findByRole("button", { name: "Chapter One" }),
		).toHaveFocus();
		await person.keyboard("{Escape}");
		expect(contents).toHaveAttribute("aria-expanded", "false");
		expect(contents).toHaveFocus();

		await person.keyboard("f");
		const words = screen.getByRole("searchbox", {
			name: "Words to look for in the book",
		});
		expect(words).toHaveFocus();
		await person.type(words, "whale{Enter}");
		expect(await screen.findByText("Places found: 1")).toBeInTheDocument();
		await person.click(
			screen.getByRole("button", {
				name: /^Page 8:\s*a white ledger and a whale$/,
			}),
		);
		expect(
			screen.getByRole("figure", { name: "Page 8 of Emma" }),
		).toBeInTheDocument();
		await person.click(words);
		await person.keyboard("{Escape}");
		expect(screen.getByRole("button", { name: "Search" })).toHaveFocus();

		await person.click(screen.getByRole("button", { name: "Keys" }));
		const help = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
		expect(help).toHaveFocus();
		await person.keyboard("{ArrowRight}");
		expect(page()).toHaveValue("8");
		await person.tab();
		expect(within(help).getByRole("button", { name: "Close" })).toHaveFocus();
		await person.tab();
		expect(within(help).getByRole("button", { name: "Close" })).toHaveFocus();
		await person.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Keys" })).toHaveFocus();
	});
});

describe("the audiobook player", () => {
	const timeline = (format: "mp3" | "m4b") => ({
		durationMs: 110_000,
		complete: true,
		parts: [
			{
				fileId: "file-a",
				format,
				mediaType: format === "mp3" ? "audio/mpeg" : "audio/mp4",
				name: `Emma 1.${format}`,
				startMs: 0,
				durationMs: 60_000,
			},
			{
				fileId: "file-b",
				format,
				mediaType: format === "mp3" ? "audio/mpeg" : "audio/mp4",
				name: `Emma 2.${format}`,
				startMs: 60_000,
				durationMs: 50_000,
			},
		],
		chapters: [
			{ title: "Volume I", fileId: "file-a", startMs: 0, endMs: 30_000 },
			{ title: "Volume II", fileId: "file-a", startMs: 30_000, endMs: 60_000 },
			{
				title: "Volume III",
				fileId: "file-b",
				startMs: 60_000,
				endMs: 110_000,
			},
		],
	});
	function withAudiobook(format: "mp3" | "m4b") {
		const file = (id: string, name: string) => ({
			id,
			kind: "audio",
			format,
			name,
			size: 1_000_000,
			missing: false,
			drm: false,
			extractState: "done",
		});
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Emma", {
				files: [
					file("file-a", `Emma 1.${format}`),
					file("file-b", `Emma 2.${format}`),
				],
			});
		server.audio["book-1"] = timeline(format);
	}
	// The test browser has media elements that cannot play; these stand in.
	function playable(answer: string) {
		vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue(
			answer as CanPlayTypeResult,
		);
		vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(function (
			this: HTMLMediaElement,
		) {
			this.dispatchEvent(new Event("loadedmetadata"));
		});
		vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(
			async function (this: HTMLMediaElement) {
				this.dispatchEvent(new Event("play"));
			},
		);
		vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
			this: HTMLMediaElement,
		) {
			this.dispatchEvent(new Event("pause"));
		});
	}
	const audio = () => document.querySelector("audio") as HTMLAudioElement;
	const saves = () =>
		server.requests
			.filter((r) => r.method === "PUT" && r.path.includes("/progress/audio"))
			.map((r) => r.body);

	it("plays a book in parts as one, from where it was left, and goes on across pages", async () => {
		const person = userEvent.setup();
		playable("maybe");
		withAudiobook("mp3");
		server.progress["book-1"] = {
			audio: {
				fileId: "file-b",
				locator: "75000",
				fraction: 0.68,
				positionMs: 75_000,
				clientId: "phone",
				updatedAt: "2026-01-02T00:00:00Z",
			},
			finishes: 0,
		};
		const { router, queryClient } = renderApp("/books/book-1");
		// As the app keeps answers: the book page shown again must not rely
		// on its answer being old already.
		queryClient.setDefaultOptions({
			queries: { retry: false, staleTime: 30_000 },
		});
		await person.click(await screen.findByRole("link", { name: "Listen" }));
		expect(router.state.location.pathname).toBe("/books/book-1/listen");

		expect(await screen.findByTestId("position")).toHaveTextContent("1:15");
		expect(audio().getAttribute("src")).toContain("/files/file-b/");
		expect(screen.getByRole("button", { name: /^Volume III/ })).toHaveAttribute(
			"aria-current",
			"true",
		);

		await person.click(screen.getByRole("button", { name: "Play" }));
		expect(
			await screen.findByRole("button", { name: "Pause" }),
		).toBeInTheDocument();
		// Back across the start of the second part, into the first.
		await person.click(screen.getByRole("button", { name: /^Volume II(?!I)/ }));
		expect(audio().getAttribute("src")).toContain("/files/file-a/");
		expect(screen.getByTestId("position")).toHaveTextContent("0:30");
		await waitFor(() =>
			expect(saves().at(-1)).toMatchObject({
				fileId: "file-a",
				positionMs: 30_000,
				locator: "30000",
				chapter: "Volume II",
			}),
		);
		expect(saves().at(-1)).toMatchObject({ basedOn: "2026-01-02T00:00:00Z" });

		await person.selectOptions(
			screen.getByRole("combobox", { name: "Speed" }),
			"1.5×",
		);
		expect(audio().playbackRate).toBe(1.5);

		// Elsewhere in the app the book plays on, in the bar along the bottom.
		await person.click(screen.getByRole("link", { name: "Back to the book" }));
		// Listening made it a book being read, which its page now says.
		expect(
			await screen.findByRole("combobox", { name: "Your status" }),
		).toHaveValue("reading");
		const bar = within(
			await screen.findByRole("region", { name: "Now playing" }),
		);
		expect(bar.getByRole("link", { name: "Emma" })).toBeInTheDocument();
		expect(bar.getByText("Volume II · 0:30")).toBeInTheDocument();
		await person.click(bar.getByRole("button", { name: "Pause" }));
		expect(bar.getByRole("button", { name: "Play" })).toBeInTheDocument();
		await person.click(bar.getByRole("button", { name: "Close the player" }));
		expect(
			screen.queryByRole("region", { name: "Now playing" }),
		).not.toBeInTheDocument();
	});

	it("is played, sought and sped up from the keyboard", async () => {
		const person = userEvent.setup();
		playable("maybe");
		withAudiobook("mp3");
		renderApp("/books/book-1/listen");
		await person.click(await screen.findByRole("button", { name: "Listen" }));
		expect(await screen.findByTestId("position")).toHaveTextContent("0:00");

		await person.keyboard("k");
		expect(
			await screen.findByRole("button", { name: "Pause" }),
		).toBeInTheDocument();
		await person.keyboard("{ArrowRight}");
		expect(screen.getByTestId("position")).toHaveTextContent("0:30");
		await person.keyboard("{Shift>}{ArrowRight}{/Shift}");
		expect(screen.getByTestId("position")).toHaveTextContent("1:00");
		expect(audio().getAttribute("src")).toContain("/files/file-b/");
		await person.keyboard("p");
		expect(screen.getByTestId("position")).toHaveTextContent("0:30");
		await person.keyboard("5");
		expect(screen.getByTestId("position")).toHaveTextContent("0:55");
		await person.keyboard("{ArrowLeft}");
		expect(screen.getByTestId("position")).toHaveTextContent("0:25");
		await person.keyboard("+");
		expect(audio().playbackRate).toBe(1.25);
		await person.keyboard("-");
		expect(audio().playbackRate).toBe(1);

		// Space on a focused button presses only the button.
		screen.getByRole("button", { name: "Next chapter" }).focus();
		await person.keyboard(" ");
		expect(screen.getByTestId("position")).toHaveTextContent("0:30");
		expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
		(document.activeElement as HTMLElement).blur();
		await person.keyboard(" ");
		expect(
			await screen.findByRole("button", { name: "Play" }),
		).toBeInTheDocument();

		await person.keyboard("?");
		const help = await screen.findByRole("dialog", {
			name: "Keyboard shortcuts",
		});
		expect(within(help).getByText("Play or pause")).toBeInTheDocument();
		await person.keyboard("k");
		expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
		await person.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	function withSecondAudiobook() {
		server.withBook("Persuasion", {
			files: [
				{
					id: "file-c",
					kind: "audio",
					format: "mp3",
					name: "Persuasion.mp3",
					size: 1_000_000,
					missing: false,
					drm: false,
					extractState: "done",
				},
			],
		});
		server.audio["book-2"] = {
			durationMs: 40_000,
			complete: true,
			parts: [
				{
					fileId: "file-c",
					format: "mp3",
					mediaType: "audio/mpeg",
					name: "Persuasion.mp3",
					startMs: 0,
					durationMs: 40_000,
				},
			],
			chapters: [
				{ title: "Chapter 1", fileId: "file-c", startMs: 0, endMs: 40_000 },
			],
		};
	}

	it("queues a book from its page, and takes it out again", async () => {
		const person = userEvent.setup();
		playable("maybe");
		withAudiobook("mp3");
		withSecondAudiobook();
		renderApp("/books/book-2");
		await person.click(await screen.findByRole("button", { name: "Add to queue" }));
		await waitFor(() => expect(server.queue).toEqual(["book-2"]));
		await person.click(
			await screen.findByRole("button", { name: "Take out of the queue" }),
		);
		await waitFor(() => expect(server.queue).toEqual([]));
		await person.click(await screen.findByRole("button", { name: "Play next" }));
		await waitFor(() => expect(server.queue).toEqual(["book-2"]));
	});

	it("lists what is up next, in an order the person changes", async () => {
		const person = userEvent.setup();
		playable("maybe");
		withAudiobook("mp3");
		withSecondAudiobook();
		server.withBook("Sense", { files: [...server.books[1]!.files] });
		server.audio["book-3"] = server.audio["book-2"]!;
		server.queue = ["book-2", "book-3"];
		renderApp("/books/book-1/listen");
		await person.click(await screen.findByRole("button", { name: "Listen" }));
		const list = within(await screen.findByRole("region", { name: "Up next" }));
		await person.click(list.getByRole("button", { name: "Move Sense up" }));
		await waitFor(() => expect(server.queue).toEqual(["book-3", "book-2"]));
		await person.click(
			await list.findByRole("button", { name: "Take Persuasion out of the queue" }),
		);
		await waitFor(() => expect(server.queue).toEqual(["book-3"]));
		await person.click(list.getByRole("button", { name: "Clear the queue" }));
		await waitFor(() => expect(server.queue).toEqual([]));
		expect(screen.queryByRole("region", { name: "Up next" })).not.toBeInTheDocument();
	});

	it("plays the next book in the queue when one ends, from where it was left", async () => {
		const person = userEvent.setup();
		playable("maybe");
		withAudiobook("mp3");
		withSecondAudiobook();
		server.queue = ["book-2"];
		server.progress["book-2"] = {
			audio: {
				fileId: "file-c",
				locator: "20000",
				fraction: 0.5,
				positionMs: 20_000,
				clientId: "phone",
				updatedAt: "2026-01-02T00:00:00Z",
			},
			finishes: 0,
		};
		renderApp("/books/book-1/listen");
		await person.click(await screen.findByRole("button", { name: "Listen" }));
		await person.click(await screen.findByRole("button", { name: /^Volume III/ }));
		expect(audio().getAttribute("src")).toContain("/files/file-b/");

		fireEvent.ended(audio());

		await waitFor(() => expect(audio().getAttribute("src")).toContain("/files/file-c/"));
		// The finished book's end was saved before the next began.
		expect(saves().at(-1)).toMatchObject({ fileId: "file-b", positionMs: 110_000 });
		expect(server.queue).toEqual([]);
		const bar = within(await screen.findByRole("region", { name: "Now playing" }));
		expect(bar.getByRole("link", { name: "Persuasion" })).toBeInTheDocument();
		expect(bar.getByText("Chapter 1 · 0:20")).toBeInTheDocument();
		expect(bar.getByRole("button", { name: "Pause" })).toBeInTheDocument();
	});

	it("stops at the end of the chapter instead of going on to the queue", async () => {
		const person = userEvent.setup();
		playable("maybe");
		withAudiobook("mp3");
		withSecondAudiobook();
		server.queue = ["book-2"];
		renderApp("/books/book-1/listen");
		await person.click(await screen.findByRole("button", { name: "Listen" }));
		await person.click(await screen.findByRole("button", { name: /^Volume III/ }));
		await person.selectOptions(
			screen.getByRole("combobox", { name: "Sleep timer" }),
			"At the end of the chapter",
		);
		fireEvent.ended(audio());
		await waitFor(() =>
			expect(screen.getByRole("combobox", { name: "Sleep timer" })).toHaveValue("off"),
		);
		expect(audio().getAttribute("src")).toContain("/files/file-b/");
		expect(server.queue).toEqual(["book-2"]);
	});

	/** Puts the audio element at a time of its part and lets the player see it. */
	function playedTo(seconds: number) {
		Object.defineProperty(audio(), "currentTime", {
			value: seconds,
			configurable: true,
			writable: true,
		});
		fireEvent.timeUpdate(audio());
	}

	it("fades out and stops at the end of the chapter, and keeps going when asked for more", async () => {
		const person = userEvent.setup();
		playable("maybe");
		withAudiobook("mp3");
		renderApp("/books/book-1/listen");
		await person.click(await screen.findByRole("button", { name: "Listen" }));
		await person.click(await screen.findByRole("button", { name: "Play" }));
		const sleep = screen.getByRole("combobox", { name: "Sleep timer" });
		await person.selectOptions(sleep, "At the end of the chapter");
		expect(screen.getByRole("button", { name: "Keep listening for 15 more minutes" })).toBeInTheDocument();

		playedTo(10);
		expect(audio().volume).toBe(1);
		playedTo(22.5);
		expect(audio().volume).toBeCloseTo(0.5, 1);
		await person.click(screen.getByRole("button", { name: "Keep listening for 15 more minutes" }));
		// One chapter on: Volume II ends at 60 s, the volume is back.
		expect(audio().volume).toBe(1);
		playedTo(31);
		expect(audio().volume).toBe(1);
		expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();

		playedTo(59.9);
		expect(audio().volume).toBeLessThan(0.05);
		playedTo(60.2);
		expect(await screen.findByRole("button", { name: "Play" })).toBeInTheDocument();
		expect(sleep).toHaveValue("off");
		expect(audio().volume).toBe(1);

		// Just after it stopped, one more press starts it again.
		await person.click(screen.getByRole("button", { name: "Keep listening for 15 more minutes" }));
		expect(await screen.findByRole("button", { name: "Pause" })).toBeInTheDocument();
		expect(sleep).toHaveValue("until");
	});

	it("starts a sleep timer by itself in the hours the person chose", async () => {
		const person = userEvent.setup();
		playable("maybe");
		withAudiobook("mp3");
		renderApp("/books/book-1/listen");
		await person.click(await screen.findByRole("button", { name: "Listen" }));
		await person.click(screen.getByRole("checkbox", { name: "Start a sleep timer by itself at night" }));
		// The same hour twice is all day.
		fireEvent.change(screen.getByLabelText("From"), { target: { value: "08:00" } });
		fireEvent.change(screen.getByLabelText("Until"), { target: { value: "08:00" } });
		await person.selectOptions(screen.getByRole("combobox", { name: "Timer length" }), "In 45 minutes");
		expect(JSON.parse(localStorage.getItem("gotome.player.night") ?? "{}")).toMatchObject({
			enabled: true,
			minutes: 45,
		});
		const sleep = screen.getByRole("combobox", { name: "Sleep timer" });
		expect(sleep).toHaveValue("off");
		await person.click(screen.getByRole("button", { name: "Play" }));
		await waitFor(() => expect(sleep).toHaveValue("until"));
		expect(screen.getByRole("option", { name: /^At \d/ })).toBeInTheDocument();
	});

	it("keeps off, when the person said off, until the night hours are over", async () => {
		const person = userEvent.setup();
		playable("maybe");
		withAudiobook("mp3");
		localStorage.setItem(
			"gotome.player.night",
			JSON.stringify({ enabled: true, from: "08:00", to: "08:00", minutes: 30 }),
		);
		renderApp("/books/book-1/listen");
		await person.click(await screen.findByRole("button", { name: "Listen" }));
		const sleep = screen.getByRole("combobox", { name: "Sleep timer" });
		await person.click(screen.getByRole("button", { name: "Play" }));
		await waitFor(() => expect(sleep).toHaveValue("until"));
		await person.selectOptions(sleep, "Off");
		await person.click(screen.getByRole("button", { name: "Pause" }));
		await person.click(screen.getByRole("button", { name: "Play" }));
		expect(sleep).toHaveValue("off");
		// The next night: the saved end has passed.
		localStorage.setItem("gotome.player.nightQuiet", String(Date.now() - 1000));
		await person.click(screen.getByRole("button", { name: "Pause" }));
		await person.click(screen.getByRole("button", { name: "Play" }));
		await waitFor(() => expect(sleep).toHaveValue("until"));
	});

	it("does not start a timer outside the chosen hours", async () => {
		const person = userEvent.setup();
		playable("maybe");
		withAudiobook("mp3");
		const hour = new Date().getHours();
		const clock = (h: number) => `${String((h + 24) % 24).padStart(2, "0")}:00`;
		localStorage.setItem(
			"gotome.player.night",
			JSON.stringify({ enabled: true, from: clock(hour + 2), to: clock(hour + 3), minutes: 30 }),
		);
		renderApp("/books/book-1/listen");
		await person.click(await screen.findByRole("button", { name: "Listen" }));
		await person.click(await screen.findByRole("button", { name: "Play" }));
		expect(screen.getByRole("combobox", { name: "Sleep timer" })).toHaveValue("off");
	});

	it("boosts the volume through a gain node and a limiter, and remembers it", async () => {
		const person = userEvent.setup();
		playable("maybe");
		withAudiobook("mp3");
		const made: { gain: { gain: { value: number } }; limiter: { threshold: { value: number } } }[] = [];
		class FakeContext {
			destination = {};
			resume = async () => {};
			createMediaElementSource = () => ({ connect: () => {} });
			createGain() {
				const gain = { gain: { value: 1 }, connect: () => {} };
				made.push({ gain, limiter: { threshold: { value: 0 } } });
				return gain;
			}
			createDynamicsCompressor() {
				const limiter = {
					threshold: { value: 0 },
					knee: { value: 0 },
					ratio: { value: 0 },
					attack: { value: 0 },
					release: { value: 0 },
					connect: () => {},
				};
				made.at(-1)!.limiter = limiter;
				return limiter;
			}
		}
		vi.stubGlobal("AudioContext", FakeContext);
		renderApp("/books/book-1/listen");
		await person.click(await screen.findByRole("button", { name: "Listen" }));
		const boost = await screen.findByRole("combobox", { name: "Volume boost" });
		expect(boost).toHaveValue("1");
		await person.selectOptions(boost, "1.5×");
		expect(made).toHaveLength(1);
		expect(made[0]?.gain.gain.value).toBe(1.5);
		expect(made[0]?.limiter.threshold.value).toBeLessThan(0);
		expect(localStorage.getItem("gotome.player.boost")).toBe("1.5");
		// The fade of a sleep timer goes down from the boosted volume.
		await person.click(screen.getByRole("button", { name: "Play" }));
		await person.selectOptions(
			screen.getByRole("combobox", { name: "Sleep timer" }),
			"At the end of the chapter",
		);
		playedTo(22.5);
		expect(made[0]?.gain.gain.value).toBeCloseTo(0.75, 1);
		expect(audio().volume).toBe(1);
		await person.selectOptions(boost, "Off");
		expect(made).toHaveLength(1);
		expect(made[0]?.gain.gain.value).toBeCloseTo(0.5, 1);
	});

	it("offers no boost in a browser without Web Audio", async () => {
		const person = userEvent.setup();
		playable("maybe");
		withAudiobook("mp3");
		vi.stubGlobal("AudioContext", undefined);
		renderApp("/books/book-1/listen");
		await person.click(await screen.findByRole("button", { name: "Listen" }));
		await screen.findByRole("combobox", { name: "Sleep timer" });
		expect(screen.queryByRole("combobox", { name: "Volume boost" })).not.toBeInTheDocument();
	});

	it("says which formats this browser cannot play, and offers the files", async () => {
		const person = userEvent.setup();
		playable("");
		withAudiobook("m4b");
		renderApp("/books/book-1");
		await person.click(await screen.findByRole("link", { name: "Listen" }));
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"This browser cannot play M4B files.",
		);
		expect(
			screen.getByRole("link", { name: "Download Emma 1.m4b" }),
		).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Play" })).toBeDisabled();
		expect(audio().getAttribute("src")).toBeNull();
	});
});

describe("reading statistics", () => {
	it("shows the person's own figures, years with re-reads, and their history", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Emma");
		server.stats = {
			days: [
				{
					date: "2026-10-03",
					pages: 100,
					readingMinutes: 40,
					listeningMinutes: 0,
				},
				{
					date: "2026-10-04",
					pages: 30,
					readingMinutes: 20,
					listeningMinutes: 30,
				},
			],
			pagesPerDay: 4.3,
			readingMinutesPerDay: 2.2,
			listeningMinutesPerDay: 1,
			totalPages: 160,
			totalReadingMinutes: 75,
			totalListeningMinutes: 30,
			pagesEstimated: true,
			years: [
				{ year: 2026, finishes: 1, books: 1 },
				{ year: 2025, finishes: 2, books: 1 },
			],
			undated: 2,
			history: [
				{
					bookId: "book-1",
					title: "Emma",
					event: "finished",
					date: "2025-11-01",
				},
			],
		};
		renderApp("/");
		await person.click(await screen.findByRole("link", { name: "Statistics" }));

		expect(
			await screen.findByRole("heading", { name: "Your reading", level: 1 }),
		).toBeInTheDocument();
		const figure = (label: string) =>
			screen.getByText(label).nextElementSibling?.textContent;
		expect(figure("Pages a day")).toBe("≈ 4.3");
		expect(figure("Reading in all")).toBe("1 h 15 min");
		expect(figure("Listening a day")).toBe("1 min");
		expect(
			screen.getByText(/estimated from the length of their text/),
		).toBeInTheDocument();
		expect(
			screen.getByText(/2 finished, 1 book/),
		).toBeInTheDocument();
		expect(
			screen.getByText("Completed without a date: 2, in no year"),
		).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Emma" })).toHaveAttribute(
			"href",
			"/books/book-1",
		);
		expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(
			3,
		);

		await person.click(screen.getByRole("button", { name: "7 days" }));
		await waitFor(() =>
			expect(server.requests.filter((r) => r.path.startsWith("/me/stats")).at(-1)?.path).toMatch(
				/^\/me\/stats\?days=7&tz=/,
			),
		);
	});
});

describe("the wishlist", () => {
	it("finds a book with the providers, wishes for it, and keeps it out of the library", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Persuasion");
		server.candidates.search = {
			candidates: [
				{
					provider: "openlibrary",
					id: "OL1",
					score: 0.9,
					title: "Emma",
					publisher: "John Murray",
					published: "1815",
					contributors: [{ name: "Jane Austen", role: "author" }],
					tags: [],
					identifiers: [{ type: "isbn", value: "9780141439587" }],
				},
			],
			failures: [],
		};
		const { router } = renderApp("/");
		await person.click(await screen.findByRole("link", { name: "Wishlist" }));
		expect(
			await screen.findByText("Nothing on your list yet."),
		).toBeInTheDocument();

		await person.type(screen.getByRole("textbox", { name: "Title" }), "Emma");
		await person.click(screen.getByRole("button", { name: "Look it up" }));
		expect(server.requests.at(-1)?.path).toBe("/metadata/search?title=Emma");
		await person.click(
			await screen.findByRole("button", { name: "Wish for Emma" }),
		);

		expect(
			await screen.findByText(/^Not in the library yet\. It is wished for/),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/books/book-2");
		// Wanting a book the library lacks is wanting to have it.
		expect(
			screen.getByRole("combobox", { name: "Your status" }),
		).toHaveDisplayValue("Wishlist");
		expect(
			server.requests.find((r) => r.path === "/books/wishes")?.body,
		).toMatchObject({
			status: "wishlist",
			provider: "openlibrary",
			title: "Emma",
			publisher: "John Murray",
			identifiers: [{ type: "isbn", value: "9780141439587" }],
		});

		await person.click(screen.getByRole("link", { name: "Library" }));
		expect(
			await inBooks().findByRole("link", { name: /^Persuasion/ }),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("link", { name: /^Emma/ }),
		).not.toBeInTheDocument();
		const persuasion = server.books.find((b) => b.title === "Persuasion");
		if (persuasion) {
			persuasion.reading = { status: "wishlist" };
		}
		await person.click(screen.getByRole("link", { name: "Wishlist" }));
		const missing = within(
			await screen.findByRole("region", { name: "Not in the library yet" }),
		);
		expect(missing.getByRole("link", { name: /^Emma/ })).toBeInTheDocument();
		expect(
			missing.queryByRole("link", { name: /^Persuasion/ }),
		).not.toBeInTheDocument();
		const held = within(screen.getByRole("region", { name: "Want to read" }));
		expect(held.getByRole("link", { name: /^Persuasion/ })).toBeInTheDocument();

		await person.click(held.getByRole("link", { name: /^Persuasion/ }));
		expect(
			await screen.findByRole("combobox", { name: "Your status" }),
		).toHaveDisplayValue("Want to read");
	});
});

describe("reading history", () => {
	it("adds a book the library lacks as read, with stars and the day it was finished", async () => {
		const person = userEvent.setup();
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita").withLibrary("Novels");
		server.candidates.search = {
			candidates: [
				{
					provider: "openlibrary",
					id: "OL1",
					score: 0.9,
					title: "Emma",
					contributors: [{ name: "Jane Austen", role: "author" }],
					tags: [],
					identifiers: [],
				},
			],
			failures: [],
		};
		renderApp("/wishlist");
		await person.type(await screen.findByRole("textbox", { name: "Title" }), "Emma");
		await person.click(screen.getByRole("button", { name: "Look it up" }));
		await person.click(await screen.findByRole("button", { name: "Add Emma as read" }));
		await person.selectOptions(screen.getByRole("combobox", { name: "Your rating" }), "4");
		fireEvent.change(screen.getByLabelText("Finished on"), { target: { value: "2017-05-06" } });
		await person.click(screen.getByRole("button", { name: "Add to my reading" }));

		expect(await screen.findByRole("combobox", { name: "Your status" })).toHaveDisplayValue("Completed");
		expect(server.requests.find((r) => r.path === "/books/wishes")?.body).toMatchObject({
			status: "completed",
			rating: 4,
			finishedOn: "2017-05-06",
			title: "Emma",
		});
	});

	it("lists what the person read, owned or not, and narrows it by year and a search", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Dusk", { reading: { status: "completed", rating: 5, finishedOn: "2021-03-14" } })
			.withBook("Ironbridge", {
				placeholder: true,
				reading: { status: "completed", rating: 4, finishedOn: "2019-07-02" },
			});
		renderApp("/stats");
		const history = within(await screen.findByRole("region", { name: "Everything you read" }));
		expect(await history.findByRole("link", { name: /^Dusk/ })).toBeInTheDocument();
		expect(history.getByRole("link", { name: /^Ironbridge/ })).toBeInTheDocument();
		expect(history.getByText(/Not in the library/)).toBeInTheDocument();

		await person.selectOptions(history.getByRole("combobox", { name: "Year" }), "2019");
		await waitFor(() => expect(history.queryByRole("link", { name: /^Dusk/ })).not.toBeInTheDocument());
		expect(history.getByRole("link", { name: /^Ironbridge/ })).toBeInTheDocument();
		await person.selectOptions(history.getByRole("combobox", { name: "Year" }), "");
		await person.type(history.getByRole("searchbox", { name: "Title or author" }), "dusk");
		await waitFor(() => expect(history.queryByRole("link", { name: /^Ironbridge/ })).not.toBeInTheDocument());
	});

	it("keeps a private note on a book", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Dusk");
		renderApp("/books/book-1");
		await person.type(await screen.findByRole("textbox", { name: "Private note" }), "Spice.");
		await person.click(screen.getByRole("button", { name: "Save note" }));
		await waitFor(() =>
			expect(server.requests.find((r) => r.path === "/books/book-1/note")?.body).toEqual({ note: "Spice." }),
		);
	});
});

describe("importing a reading history", () => {
	const preview = {
		id: "imp-1",
		source: "goodreads",
		state: "preview",
		library: "lib-1",
		overwrite: false,
		total: 6,
		matched: 1,
		new: 3,
		ambiguous: 1,
		maybe: 1,
		skipped: 1,
		roundedRatings: 2,
		maybes: [
			{
				row: 4,
				title: "Die Abenteuer des Sherlock Holmes",
				authors: ["Arthur Conan Doyle"],
				candidates: [
					{ id: "b-3", libraryId: "lib-1", title: "The Adventures of Sherlock Holmes", authors: ["Arthur Conan Doyle"], authorKeys: [], formats: [], addedAt: "2024-01-01T00:00:00Z", status: "unread", placeholder: false, filesMissing: false, ereaderFindings: [] },
				],
				skip: false,
			},
		],
		ambiguities: [
			{
				row: 3,
				title: "Emma",
				authors: ["Jane Austen"],
				candidates: [
					{ id: "b-1", libraryId: "lib-1", title: "Emma", authors: ["Jane Austen"], authorKeys: [], formats: [], addedAt: "2024-01-01T00:00:00Z", status: "unread", placeholder: false, filesMissing: false, ereaderFindings: [] },
					{ id: "b-2", libraryId: "lib-1", title: "Emma", authors: ["Jane Austen"], authorKeys: [], formats: [], addedAt: "2024-01-01T00:00:00Z", status: "unread", placeholder: false, filesMissing: false, ereaderFindings: [] },
				],
				skip: false,
			},
		],
		skippedRows: [{ row: 6, title: "Odd One", message: "The row's shelf is none GOtome knows." }],
		outcomes: {},
	} as const;

	it("previews an export, takes a choice for the ambiguous row, and imports", async () => {
		const person = userEvent.setup();
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita").withLibrary("Novels");
		server.importPreview = structuredClone(preview) as unknown as typeof server.importPreview;
		renderApp("/profile");
		const section = within(await screen.findByRole("region", { name: "Import reading history" }));
		await person.upload(
			section.getByLabelText("Export file (CSV)"),
			new File(["Title,Exclusive Shelf\n"], "goodreads.csv", { type: "text/csv" }),
		);
		await person.click(section.getByRole("button", { name: "Preview" }));

		expect(await section.findByText("Goodreads export")).toBeInTheDocument();
		expect(section.getByText("1 books already in your libraries")).toBeInTheDocument();
		expect(section.getByText("3 books it does not hold, to be added as books you read")).toBeInTheDocument();
		expect(section.getByText("2 ratings were in fractions of a star and are rounded to whole stars.")).toBeInTheDocument();
		expect(section.getByText(/Row 6: Odd One/)).toBeInTheDocument();

		const which = within(section.getByRole("group", { name: "Which book is Emma?" }));
		await person.click(which.getAllByRole("radio")[1] as HTMLElement);
		await waitFor(() =>
			expect(server.requests.find((r) => r.path === "/me/reading-imports/imp-1/rows/3")?.body).toEqual({
				book: "b-2",
			}),
		);
		expect(section.getByText("1 rows that look like a book of your libraries")).toBeInTheDocument();
		const maybe = within(section.getByRole("group", { name: "Is Die Abenteuer des Sherlock Holmes one of these?" }));
		expect(maybe.getByRole("radio", { name: "No, a book I read but do not own" })).toBeChecked();
		await person.click(maybe.getByRole("radio", { name: /The Adventures of Sherlock Holmes/ }));
		await waitFor(() =>
			expect(server.requests.find((r) => r.path === "/me/reading-imports/imp-1/rows/4")?.body).toEqual({
				book: "b-3",
			}),
		);
		await person.click(section.getByRole("button", { name: "Import" }));
		expect(await section.findByText("Done.")).toBeInTheDocument();
		expect(section.getByText("3 books added")).toBeInTheDocument();
	});
});

describe("recommendations", () => {
	function recommended() {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Emma")
			.withBook("Marl");
		const summary = (id: string, title: string) => ({
			id,
			libraryId: "lib-1",
			title,
			authors: [],
			authorKeys: [],
			formats: [],
			addedAt: "2026-01-01T00:00:00Z",
			status: "unread" as const,
			placeholder: false,
			filesMissing: false,
			ereaderFindings: [],
		});
		server.recommendations = {
			hasProfile: true,
			books: [
				{ book: summary("book-1", "Emma"), because: [{ id: "x-1", title: "Persuasion" }, { id: "x-2", title: "Sanditon" }] },
				{ book: summary("book-2", "Marl"), because: [{ id: "x-3", title: "Ewald" }] },
			],
		};
	}

	it("shows a For you row in the strip with why, and a page with more", async () => {
		const person = userEvent.setup();
		localStorage.removeItem("gotome.strip.folded");
		recommended();
		const { router } = renderApp("/");
		const row = within(await screen.findByRole("region", { name: "For you" }));
		expect(row.getByRole("link", { name: /^Emma/ })).toBeInTheDocument();
		expect(row.getByText("Because you liked Persuasion, Sanditon")).toBeInTheDocument();
		await person.click(row.getByRole("link", { name: "More for you" }));
		expect(router.state.location.pathname).toBe("/recommendations");
		expect(await screen.findByRole("heading", { name: "For you", level: 1 })).toBeInTheDocument();
		expect(screen.getByText("Because you liked Ewald")).toBeInTheDocument();
	});

	it("leaves a book out for good when the person is not interested", async () => {
		const person = userEvent.setup();
		recommended();
		renderApp("/recommendations");
		await person.click(await screen.findByRole("button", { name: "Not interested in Emma" }));
		await waitFor(() => expect(screen.queryByRole("link", { name: /^Emma/ })).not.toBeInTheDocument());
		expect(server.requests.some((r) => r.path === "/me/recommendations/book-1/dismiss")).toBe(true);
		expect(screen.getByRole("link", { name: /^Marl/ })).toBeInTheDocument();
	});

	it("says what it needs while there is no profile, and shows no row", async () => {
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita").withLibrary("Novels").withBook("Emma");
		renderApp("/recommendations");
		expect(await screen.findByText(/Finish or rate at least three books/)).toBeInTheDocument();
	});
});

describe("discover", () => {
	const wish = (title: string) => ({ title, provider: "openlibrary" });
	const item = (id: string, title: string, reason: DiscoverItem["reason"]): DiscoverItem => ({
		id,
		title,
		authors: ["Ada Moss"],
		year: 2021,
		provider: "openlibrary",
		identifiers: [],
		tags: [],
		people: [],
		reason,
		wish: wish(title),
	});
	function discovered(state: DiscoverList["state"] = "ready") {
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita").withLibrary("Novels");
		server.discover = {
			state,
			finishedAt: "2026-11-10T08:00:00Z",
			items: [
				item("c-1", "The Lantern Four", { kind: "series_next", name: "Lantern Cycle", stars: 0, because: ["Emma"] }),
				item("c-2", "Moss Again", { kind: "author", name: "Ada Moss", stars: 5, because: [] }),
				item("c-3", "Fen Tale", { kind: "genre", name: "fantasy", stars: 0, because: ["Emma", "Persuasion"] }),
			],
		};
	}

	it("lists books by reason, each saying why", async () => {
		discovered();
		renderApp("/discover");
		expect(await screen.findByRole("heading", { name: "Discover", level: 1 })).toBeInTheDocument();
		const next = within(await screen.findByRole("region", { name: "Next in your series" }));
		expect(next.getByText("The Lantern Four")).toBeInTheDocument();
		expect(next.getByText("Next in Lantern Cycle")).toBeInTheDocument();
		expect(next.getByText("Like Emma")).toBeInTheDocument();
		const authors = within(screen.getByRole("region", { name: "By authors you rated" }));
		expect(authors.getByText("By Ada Moss, whom you rated 5 stars")).toBeInTheDocument();
		const genre = within(screen.getByRole("region", { name: "In genres you read" }));
		expect(genre.getByText("In Fantasy, which you read a lot")).toBeInTheDocument();
		expect(screen.getByText(/Last looked on/)).toBeInTheDocument();
	});

	it("wishes for a book with what the server sent, and the book leaves the page", async () => {
		const person = userEvent.setup();
		discovered();
		renderApp("/discover");
		await person.click(await screen.findByRole("button", { name: "Add The Lantern Four to wishlist" }));
		await waitFor(() => expect(screen.queryByText("The Lantern Four")).not.toBeInTheDocument());
		expect(server.requests.find((r) => r.path === "/books/wishes")?.body).toEqual(wish("The Lantern Four"));
		expect(screen.getByText("Moss Again")).toBeInTheDocument();
	});

	it("leaves a book out when the person is not interested", async () => {
		const person = userEvent.setup();
		discovered();
		renderApp("/discover");
		await person.click(await screen.findByRole("button", { name: "Not interested in Moss Again" }));
		await waitFor(() => expect(screen.queryByText("Moss Again")).not.toBeInTheDocument());
		expect(server.requests.some((r) => r.path === "/me/discover/c-2/dismiss")).toBe(true);
		expect(screen.getByText("Fen Tale")).toBeInTheDocument();
	});

	it("opens a book's details at the side, with its address, and closes them again", async () => {
		const person = userEvent.setup();
		discovered();
		server.discover = {
			...server.discover!,
			items: server.discover!.items.map((i) =>
				i.id === "c-2"
					? {
							...i,
							subtitle: "A Second Tale",
							publisher: "Quay Press",
							pageCount: 312,
							language: "en",
							published: "2021-05-04",
							description: "A long description of the whole book.",
							identifiers: [{ type: "isbn", value: "9780306406157" }],
							tags: ["Sea stories", "Adventure"],
							people: [{ name: "Ada Moss", key: "ada-moss" }],
						}
					: i,
			),
		};
		const { router } = renderApp("/discover");
		const opener = await screen.findByRole("button", { name: "Moss Again" });
		await person.click(opener);
		const panel = await screen.findByRole("dialog", { name: "Moss Again" });
		expect(router.state.location.search).toEqual({ book: "c-2" });
		const inside = within(panel);
		expect(inside.getByRole("link", { name: "Ada Moss" })).toHaveAttribute("href", "/authors/ada-moss");
		for (const text of ["A Second Tale", "Quay Press", "312", "9780306406157", "Sea stories, Adventure", "Open Library", "A long description of the whole book.", "By Ada Moss, whom you rated 5 stars"]) {
			expect(inside.getByText(text)).toBeInTheDocument();
		}
		await person.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(router.state.location.search).toEqual({});
		expect(opener).toHaveFocus();
	});

	it("opens the details from the address, and wishes or dismisses from the panel", async () => {
		const person = userEvent.setup();
		discovered();
		renderApp("/discover?book=c-1");
		const panel = await screen.findByRole("dialog", { name: "The Lantern Four" });
		await person.click(within(panel).getByRole("button", { name: "Add to wishlist" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(server.requests.find((r) => r.path === "/books/wishes")?.body).toEqual(wish("The Lantern Four"));
		await person.click(await screen.findByRole("button", { name: "Moss Again" }));
		await person.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Not interested" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(server.requests.some((r) => r.path === "/me/discover/c-2/dismiss")).toBe(true);
	});

	it("closes the details on a click outside and drops an address that names no book", async () => {
		const person = userEvent.setup();
		discovered();
		const { unmount } = renderApp("/discover?book=c-3");
		const panel = await screen.findByRole("dialog", { name: "Fen Tale" });
		await person.pointer({ target: panel.parentElement as HTMLElement, keys: "[MouseLeft]" });
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		unmount();
		renderApp("/discover?book=gone");
		await screen.findByText("Moss Again");
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	it("says a book was read elsewhere, with stars, and takes it back from the list", async () => {
		const person = userEvent.setup();
		discovered();
		renderApp("/discover");
		await person.click(await screen.findByRole("button", { name: "I already read Moss Again" }));
		await person.click(screen.getByRole("button", { name: "4 of 5 stars" }));
		await waitFor(() => expect(screen.queryByRole("button", { name: "Moss Again" })).not.toBeInTheDocument());
		const sent = server.requests.find((r) => r.path === "/me/discover/c-2/read");
		expect(sent?.body).toEqual({ stars: 4 });
		expect(server.requests.some((r) => r.path === "/books/wishes")).toBe(false);
		const summary = await screen.findByText("Read elsewhere (1)");
		await person.click(summary);
		expect(screen.getByText(/Moss Again · Ada Moss · 4 of 5 stars/)).toBeInTheDocument();
		await person.click(screen.getByRole("button", { name: "Offer Moss Again again" }));
		await waitFor(() => expect(screen.queryByText("Read elsewhere (1)")).not.toBeInTheDocument());
	});

	it("says a book was read elsewhere without stars from the details panel", async () => {
		const person = userEvent.setup();
		discovered();
		renderApp("/discover?book=c-3");
		const panel = await screen.findByRole("dialog", { name: "Fen Tale" });
		await person.click(within(panel).getByRole("button", { name: "I already read Fen Tale" }));
		await person.click(within(panel).getByRole("button", { name: "No rating" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(server.requests.find((r) => r.path === "/me/discover/c-3/read")?.body).toEqual({});
	});

	it("asks for a run the first time, and says it is under way", async () => {
		const person = userEvent.setup();
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita").withLibrary("Novels");
		renderApp("/discover");
		await person.click(await screen.findByRole("button", { name: "Find books for me" }));
		expect(await screen.findByRole("status")).toHaveTextContent("Looking for books");
		expect(server.requests.some((r) => r.method === "POST" && r.path === "/me/discover/run")).toBe(true);
	});

	const progress = (over: Partial<NonNullable<DiscoverList["progress"]>> = {}): NonNullable<DiscoverList["progress"]> => ({
		startedAt: "2026-11-13T08:00:00Z",
		planned: true,
		authors: { asked: 5, planned: 10 },
		series: { asked: 4, planned: 8 },
		genres: { asked: 3, planned: 3 },
		activity: "working",
		backingOff: [],
		...over,
	});

	it("shows how far a run is while it works, and the books found so far", async () => {
		discovered("running");
		server.discover = { ...server.discover!, progress: progress() };
		renderApp("/discover");
		const bar = await screen.findByRole("progressbar", { name: "How far the search for books is" });
		expect(bar).toHaveAttribute("aria-valuenow", "12");
		expect(bar).toHaveAttribute("aria-valuemax", "21");
		expect(screen.getByText("Asked about 12 of 21 authors, series and genres")).toBeInTheDocument();
		expect(screen.getByText(/5 of 10 authors, 4 of 8 series, 3 of 3 genres/)).toBeInTheDocument();
		expect(screen.getByText(/Asking the sources now/)).toBeInTheDocument();
		expect(screen.getByText("The Lantern Four")).toBeInTheDocument();
	});

	it("says when a run waits for the next pass and when a source asked to be left alone", async () => {
		discovered("running");
		server.discover = {
			...server.discover!,
			progress: progress({
				activity: "waiting",
				nextPassAt: new Date(Date.now() + 3 * 60_000 - 5_000).toISOString(),
				backingOff: [{ provider: "hardcover", until: "2026-11-13T08:30:00Z" }],
			}),
		};
		renderApp("/discover");
		expect(await screen.findByText(/Waiting for the next pass, in about 3 min/)).toBeInTheDocument();
		expect(screen.getByText(/hardcover asked to be left alone until .*the search goes on without it/)).toBeInTheDocument();
	});

	it("says it is getting ready before a pass has worked out what to ask, and shows no bar once ready", async () => {
		discovered("running");
		server.discover = {
			...server.discover!,
			progress: progress({ planned: false, authors: { asked: 0, planned: 0 }, series: { asked: 0, planned: 0 }, genres: { asked: 0, planned: 0 } }),
		};
		const { unmount } = renderApp("/discover");
		expect(await screen.findByText("Getting ready to look for books.")).toBeInTheDocument();
		expect(screen.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
		unmount();
		discovered("ready");
		renderApp("/discover");
		expect(await screen.findByText(/Last looked on/)).toBeInTheDocument();
		expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
	});

	it("says why there is nothing when it is off or the server is offline", async () => {
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita").withLibrary("Novels");
		server.discover = { state: "off", items: [] };
		const { unmount } = renderApp("/discover");
		expect(await screen.findByText(/An administrator has not switched Discover on/)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Find books for me" })).not.toBeInTheDocument();
		unmount();
		server.discover = { state: "offline", items: [] };
		renderApp("/discover");
		expect(await screen.findByText(/This server runs offline and asks no metadata source/)).toBeInTheDocument();
	});

	it("is in the sidebar for people who keep a wishlist", async () => {
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita").withLibrary("Novels");
		renderApp("/");
		expect(await screen.findByRole("link", { name: "Discover" })).toBeInTheDocument();
	});
});

describe("collections", () => {
	function withShelf() {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Marl")
			.withBook("Ewald")
			.withBook("Emma");
	}
	const titles = () =>
		within(screen.getByRole("list", { name: "Books in this collection" }))
			.getAllByRole("button", { name: /^Move .+ up$/ })
			.map((b) =>
				b.getAttribute("aria-label")?.slice("Move ".length, -" up".length),
			);

	it("makes a collection, fills it from a book's page and a selection, and orders it", async () => {
		const person = userEvent.setup();
		withShelf();
		const { router } = renderApp("/");
		await person.click(
			await screen.findByRole("link", { name: "Collections" }),
		);
		expect(
			await screen.findByText("You have no collections yet."),
		).toBeInTheDocument();
		await person.type(
			screen.getByRole("textbox", { name: "Name" }),
			"Favourites",
		);
		await person.selectOptions(
			screen.getByRole("combobox", { name: "Who sees it" }),
			"Everyone signed in",
		);
		await person.click(screen.getByRole("button", { name: "Create" }));
		expect(
			await screen.findByRole("heading", { name: "Favourites", level: 1 }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/collections/col-1");
		expect(screen.getByText(/^No books yet/)).toBeInTheDocument();
		expect(
			server.requests.find(
				(r) => r.path === "/collections" && r.method === "POST",
			)?.body,
		).toEqual({
			name: "Favourites",
			visibility: "shared",
		});

		await router.navigate({
			to: "/books/$bookId",
			params: { bookId: "book-3" },
		});
		await person.click(
			await screen.findByText("Your collections holding it: 0"),
		);
		await person.click(
			await screen.findByRole("checkbox", { name: "Favourites" }),
		);
		expect(
			await screen.findByText("Your collections holding it: 1"),
		).toBeInTheDocument();
		expect(server.collections[0]?.books).toEqual(["book-3"]);

		await person.click(screen.getByRole("link", { name: "Library" }));
		await person.click(
			await screen.findByRole("button", { name: "Select books" }),
		);
		await person.click(
			screen.getByRole("button", { name: "Select every book that matches" }),
		);
		await person.selectOptions(
			await screen.findByRole("combobox", { name: "Add to collection" }),
			"Favourites",
		);
		expect(
			await screen.findByText("Added to Favourites: 2 not in it before."),
		).toBeInTheDocument();
		expect(
			server.requests
				.filter((r) => r.path === "/collections/col-1/books")
				.map((r) => r.body),
		).toEqual([{ books: ["book-3"] }, { library: "lib-1" }]);

		await router.navigate({
			to: "/collections/$collectionId",
			params: { collectionId: "col-1" },
		});
		await screen.findByRole("button", { name: "Move Ewald up" });
		expect(titles()).toEqual(["Emma", "Marl", "Ewald"]);
		await person.click(screen.getByRole("button", { name: "Move Ewald up" }));
		await waitFor(() => expect(titles()).toEqual(["Emma", "Ewald", "Marl"]));
		expect(server.collections[0]?.books).toEqual([
			"book-3",
			"book-2",
			"book-1",
		]);
		expect(screen.getByRole("button", { name: "Move Emma up" })).toBeDisabled();
		await person.click(
			screen.getByRole("button", { name: "Take Emma out of the collection" }),
		);
		await waitFor(() => expect(titles()).toEqual(["Ewald", "Marl"]));
	});

	it("shows another person's shared collection without letting it be changed", async () => {
		withShelf();
		server.withCollection("Classics", ["book-3", "book-1"], {
			mine: false,
			ownerName: "Edith",
			visibility: "shared",
		});
		renderApp("/collections");
		const shared = within(
			await screen.findByRole("region", { name: "Shared by others" }),
		);
		expect(shared.getByRole("link", { name: /^Classics/ })).toHaveTextContent(
			"Books: 2 · Shared by Edith",
		);
		await userEvent
			.setup()
			.click(shared.getByRole("link", { name: /^Classics/ }));
		expect(
			await screen.findByRole("link", { name: /^Emma/ }),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Edit collection" }),
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: /^Move/ }),
		).not.toBeInTheDocument();
	});

	it("renames a collection and deletes it", async () => {
		const person = userEvent.setup();
		withShelf();
		server.withCollection("Notes", ["book-1"]);
		const { router } = renderApp("/collections/col-1");
		await person.click(
			await screen.findByRole("button", { name: "Edit collection" }),
		);
		const name = screen.getByRole("textbox", { name: "Name" });
		await person.clear(name);
		await person.type(name, "To read");
		await person.click(screen.getByRole("button", { name: "Save" }));
		expect(
			await screen.findByRole("heading", { name: "To read", level: 1 }),
		).toBeInTheDocument();

		await person.click(screen.getByRole("button", { name: "Edit collection" }));
		await person.click(
			screen.getByRole("button", { name: "Delete collection" }),
		);
		await person.click(screen.getByRole("button", { name: "Yes, delete" }));
		expect(
			await screen.findByText("You have no collections yet."),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/collections");
		expect(server.books).toHaveLength(3);
	});
});

describe("smart shelves", () => {
	function withShelf() {
		const by = (name: string) => ({
			contributors: [{ name, role: "author" as const }],
		});
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Moorwalker", {
				...by("Bastian Landorf"),
				reading: { status: "unread", rating: 5 },
			})
			.withBook("Eldmoor", {
				...by("Bastian Landorf"),
				reading: { status: "completed", rating: 4 },
			})
			.withBook("Emma", {
				...by("Jane Austen"),
				reading: { status: "unread", rating: 5 },
			});
	}

	it("picks formats and stars from lists rather than typing them", async () => {
		const person = userEvent.setup();
		withShelf();
		renderApp("/smart-shelves/new");
		await person.type(
			await screen.findByRole("textbox", { name: "Name" }),
			"Good EPUBs",
		);
		const first = within(
			screen.getByRole("group", { name: "Rule 1 of Rules" }),
		);
		await person.selectOptions(
			first.getByRole("combobox", { name: "Field" }),
			"Format",
		);
		expect(first.queryByRole("textbox")).not.toBeInTheDocument();
		await person.click(first.getByRole("checkbox", { name: "EPUB" }));

		await person.click(screen.getByRole("button", { name: "Add a rule" }));
		const second = within(
			screen.getByRole("group", { name: "Rule 2 of Rules" }),
		);
		await person.selectOptions(
			second.getByRole("combobox", { name: "Field" }),
			"My rating",
		);
		await person.click(
			second.getByRole("checkbox", { name: "5 of 5 stars" }),
		);
		await person.click(screen.getByRole("button", { name: "Add a rule" }));
		const third = within(
			screen.getByRole("group", { name: "Rule 3 of Rules" }),
		);
		await person.selectOptions(
			third.getByRole("combobox", { name: "Field" }),
			"My rating",
		);
		await person.selectOptions(
			third.getByRole("combobox", { name: "Comparison" }),
			"is between",
		);
		await person.selectOptions(
			third.getByRole("combobox", { name: "From" }),
			"3 of 5 stars",
		);
		await person.click(screen.getByRole("button", { name: "Create" }));

		await waitFor(() =>
			expect(
				server.requests.find(
					(r) => r.path === "/smart-shelves" && r.method === "POST",
				)?.body,
			).toEqual({
				name: "Good EPUBs",
				visibility: "private",
				filter: JSON.stringify({
					all: [
						{ field: "format", op: "in", values: ["epub"] },
						{ field: "rating", op: "in", values: ["5"] },
						{ field: "rating", op: "between", values: ["3", ""] },
					],
				}),
			}),
		);
	});

	it("builds a shelf from rules with a live count, and what is on it follows the person's status", async () => {
		const person = userEvent.setup();
		withShelf();
		const { router } = renderApp("/collections");
		expect(
			await screen.findByText(/^No smart shelves yet/),
		).toBeInTheDocument();
		await person.click(screen.getByRole("link", { name: "New smart shelf" }));
		await person.type(
			await screen.findByRole("textbox", { name: "Name" }),
			"Next Landorf",
		);

		const first = within(
			screen.getByRole("group", { name: "Rule 1 of Rules" }),
		);
		await person.type(
			first.getByRole("textbox", { name: "Values" }),
			"Bastian Landorf",
		);
		expect(
			await screen.findByText("Books matching now: 2"),
		).toBeInTheDocument();
		await person.click(screen.getByRole("button", { name: "Add a rule" }));
		const second = within(
			screen.getByRole("group", { name: "Rule 2 of Rules" }),
		);
		await person.selectOptions(
			second.getByRole("combobox", { name: "Field" }),
			"My status",
		);
		await person.click(second.getByRole("checkbox", { name: "Unread" }));
		expect(
			await screen.findByText("Books matching now: 1"),
		).toBeInTheDocument();
		await person.click(screen.getByRole("button", { name: "Create" }));

		expect(
			await screen.findByRole("heading", { name: "Next Landorf", level: 1 }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/smart-shelves/smart-1");
		expect(
			server.requests.find(
				(r) => r.path === "/smart-shelves" && r.method === "POST",
			)?.body,
		).toEqual({
			name: "Next Landorf",
			visibility: "private",
			filter: JSON.stringify({
				all: [
					{ field: "author", op: "in", values: ["Bastian Landorf"] },
					{ field: "status", op: "in", values: ["unread"] },
				],
			}),
		});
		const books = within(
			screen.getByRole("list", { name: "Books on this shelf" }),
		);
		expect(
			await books.findByRole("link", { name: /^Moorwalker/ }),
		).toBeInTheDocument();
		expect(books.getAllByRole("link")).toHaveLength(1);

		await person.click(books.getByRole("link", { name: /^Moorwalker/ }));
		await person.selectOptions(
			await screen.findByRole("combobox", { name: "Your status" }),
			"Completed",
		);
		await waitFor(() =>
			expect(server.books[0]?.reading.status).toBe("completed"),
		);
		router.history.back();
		expect(
			await screen.findByText("No book you may see matches these rules now."),
		).toBeInTheDocument();
	});

	it("edits the rules of a shelf, with groups and rules turned round", async () => {
		const person = userEvent.setup();
		withShelf();
		server.withSmartShelf("Landorf", {
			field: "author",
			op: "in",
			values: ["Bastian Landorf"],
		});
		renderApp("/smart-shelves/smart-1");
		await person.click(
			await screen.findByRole("button", { name: "Edit smart shelf" }),
		);
		expect(
			within(screen.getByRole("group", { name: "Rule 1 of Rules" })).getByRole(
				"textbox",
				{ name: "Values" },
			),
		).toHaveValue("Bastian Landorf");
		await person.selectOptions(
			screen.getByRole("combobox", { name: "Books that match" }),
			"any rule",
		);
		await person.click(screen.getByRole("button", { name: "Add a group" }));
		const group = within(
			screen.getByRole("group", { name: "Group 2 of Rules" }),
		);
		await person.click(group.getByRole("button", { name: "Add a rule" }));
		const rule = within(
			screen.getByRole("group", { name: "Rule 1 of Group 2 of Rules" }),
		);
		await person.selectOptions(
			rule.getByRole("combobox", { name: "Field" }),
			"My rating",
		);
		await person.selectOptions(
			rule.getByRole("combobox", { name: "Comparison" }),
			"is between",
		);
		await person.selectOptions(
			rule.getByRole("combobox", { name: "From" }),
			"5 of 5 stars",
		);
		await person.click(rule.getByRole("checkbox", { name: "Not" }));
		expect(
			await screen.findByText("Books matching now: 2"),
		).toBeInTheDocument();
		await person.click(screen.getByRole("button", { name: "Save" }));

		await waitFor(() =>
			expect(JSON.parse(server.smartShelves[0]?.filter ?? "")).toEqual({
				any: [
					{ field: "author", op: "in", values: ["Bastian Landorf"] },
					{
						all: [
							{ not: { field: "rating", op: "between", values: ["5", ""] } },
						],
					},
				],
			}),
		);
		expect(
			await screen.findByRole("button", { name: "Edit smart shelf" }),
		).toBeInTheDocument();
	});

	it("shows another person's shared shelf as it matches for the viewer, without letting it be changed", async () => {
		withShelf();
		server.withSmartShelf(
			"Five stars",
			{ field: "rating", op: "in", values: ["5"] },
			{ mine: false, ownerName: "Edith", visibility: "shared" },
		);
		renderApp("/collections");
		const shelves = within(
			await screen.findByRole("region", { name: "Smart shelves" }),
		);
		expect(
			await shelves.findByRole("link", { name: /^Five stars/ }),
		).toHaveTextContent("Books: 2 · Shared by Edith");
		await userEvent
			.setup()
			.click(shelves.getByRole("link", { name: /^Five stars/ }));
		expect(
			await screen.findByRole("link", { name: /^Emma/ }),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Edit smart shelf" }),
		).not.toBeInTheDocument();
	});
});

describe("the EPUB and MOBI reader", () => {
	function withBook(format: string, name: string) {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Persuasion", {
				files: [
					{
						id: "file-1",
						kind: "ebook",
						format,
						name,
						size: 200_000,
						missing: false,
						drm: false,
						extractState: "done",
					},
				],
			});
	}
	const saves = () =>
		server.requests
			.filter((r) => r.method === "PUT" && r.path.includes("/progress/"))
			.map((r) => r.body);

	it("opens an EPUB where the person left off, turns pages, and keeps the place", async () => {
		const person = userEvent.setup();
		withBook("epub", "Persuasion.epub");
		server.progress["book-1"] = {
			ebook: {
				fileId: "file-1",
				locator: "epubcfi(/6/3)",
				fraction: 0.3,
				chapter: "One",
				clientId: "phone",
				updatedAt: "2026-01-02T00:00:00Z",
			},
			finishes: 0,
		};
		const { router } = renderApp("/books/book-1");
		await person.click(
			await screen.findByRole("link", { name: "Read Persuasion.epub" }),
		);
		expect(router.state.location.pathname).toBe("/books/book-1/read/file-1");
		expect(await screen.findByText("30%")).toBeInTheDocument();
		expect(ebook.opened).toEqual([
			{ name: "Persuasion.epub", start: "epubcfi(/6/3)" },
		]);
		expect(
			server.requests.some((r) => r.path === "/files/file-1/download"),
		).toBe(true);

		await person.click(screen.getByRole("button", { name: "Page right" }));
		expect(await screen.findByText("40%")).toBeInTheDocument();
		expect(
			screen.getByRole("region", { name: "Pages of Persuasion" }),
		).toHaveAttribute("data-chapter", "Two");
		await waitFor(() => expect(saves()).toHaveLength(1));
		expect(saves()[0]).toMatchObject({
			fileId: "file-1",
			locator: "epubcfi(/6/4)",
			fraction: 0.4,
			chapter: "Two",
			basedOn: "2026-01-02T00:00:00Z",
		});

		await person.keyboard("{ArrowRight}{ArrowRight}");
		expect(await screen.findByText("60%")).toBeInTheDocument();
		await person.keyboard("{ArrowLeft}");
		expect(await screen.findByText("50%")).toBeInTheDocument();

		await person.click(screen.getByRole("button", { name: "Contents" }));
		const contents = within(
			screen.getByRole("navigation", { name: "Contents" }),
		);
		expect(contents.getByRole("button", { name: "Two" })).toHaveAttribute(
			"aria-current",
			"location",
		);
		await person.click(contents.getByRole("button", { name: "Three" }));
		expect(await screen.findByText("80%")).toBeInTheDocument();
		expect(
			screen.queryByRole("navigation", { name: "Contents" }),
		).not.toBeInTheDocument();
		await waitFor(() =>
			expect(saves().at(-1)).toMatchObject({
				locator: "epubcfi(/6/8)",
				chapter: "Three",
			}),
		);
	});

	it("does not save a coarser place than the one it opened at", async () => {
		const person = userEvent.setup();
		withBook("epub", "Persuasion.epub");
		server.progress["book-1"] = {
			ebook: {
				fileId: "file-1",
				locator: "epubcfi(/6/3,/2,/4)",
				fraction: 0.4,
				chapter: "Two",
				clientId: "phone",
				updatedAt: "2026-01-02T00:00:00Z",
			},
			finishes: 0,
		};
		renderApp("/books/book-1");
		await person.click(
			await screen.findByRole("link", { name: "Read Persuasion.epub" }),
		);
		expect(await screen.findByText("40%")).toBeInTheDocument();
		await new Promise((resolve) => setTimeout(resolve, 900));
		expect(saves()).toHaveLength(0);

		await person.click(screen.getByRole("button", { name: "Page right" }));
		await waitFor(() => expect(saves()).toHaveLength(1));
		expect(saves()[0]).toMatchObject({ locator: "epubcfi(/6/5)" });
	});

	it("opens a place KOReader saved by how far into the book it is", async () => {
		withBook("epub", "Persuasion.epub");
		server.progress["book-1"] = {
			ebook: {
				fileId: "file-1",
				locator: "koreader:/body/DocFragment[3]/body/p[2]/text().0",
				fraction: 0.6,
				clientId: "koreader:tolino",
				updatedAt: "2026-01-02T00:00:00Z",
			},
			finishes: 0,
		};
		renderApp("/books/book-1/read/file-1");
		await waitFor(() =>
			expect(ebook.opened).toEqual([
				{ name: "Persuasion.epub", start: "fraction:0.6" },
			]),
		);
	});

	it("sets colours, text size and layout, and keeps them for the next book", async () => {
		const person = userEvent.setup();
		withBook("mobi", "Persuasion.mobi");
		renderApp("/books/book-1/read/file-1");
		expect(await screen.findByText("0%")).toBeInTheDocument();
		expect(ebook.opened).toEqual([
			{ name: "Persuasion.mobi", start: undefined },
		]);
		await person.click(screen.getByRole("button", { name: "Display" }));
		await person.selectOptions(
			screen.getByRole("combobox", { name: "Page colours" }),
			"Sepia",
		);
		await person.selectOptions(
			screen.getByRole("combobox", { name: "Layout" }),
			"Scrolling",
		);
		await person.click(screen.getByRole("button", { name: "Larger" }));
		expect(screen.getByText("Text size 110%")).toBeInTheDocument();
		await waitFor(() =>
			expect(ebook.looks.at(-1)).toEqual({
				flow: "scrolled",
				theme: "sepia",
				fontSize: 110,
			}),
		);
		expect(
			JSON.parse(localStorage.getItem("gotome.reader.look") ?? "{}"),
		).toEqual({ flow: "scrolled", theme: "sepia", fontSize: 110 });
	});

	it("reads aloud with the voice of the book's language, marks each sentence and keeps the voice chosen", async () => {
		const person = userEvent.setup();
		installSpeech([
			{ name: "Ada", voiceURI: "en-ada", lang: "en-GB" },
			{ name: "Hans", voiceURI: "de-hans", lang: "de-DE" },
		]);
		withBook("epub", "Persuasion.epub");
		renderApp("/books/book-1/read/file-1");
		expect(await screen.findByText("0%")).toBeInTheDocument();
		const button = screen.getByRole("button", { name: "Read aloud" });
		await waitFor(() => expect(button).toBeEnabled());
		await person.click(button);
		await waitFor(() =>
			expect(spoken.said.map((s) => s.text)).toEqual([
				"Satz eins bei 0.",
				"Satz zwei.",
			]),
		);
		expect(spoken.said[0]).toMatchObject({ voice: "de-hans", rate: 1 });
		expect(ebook.marked).toEqual(["Satz eins bei 0.", "Satz zwei.", null]);
		await waitFor(() => expect(button).toHaveAttribute("aria-pressed", "false"));

		await person.click(screen.getByRole("button", { name: "Display" }));
		await person.selectOptions(
			screen.getByRole("combobox", { name: "Voice" }),
			"Ada (en-GB)",
		);
		await person.selectOptions(
			screen.getByRole("combobox", { name: "Speed" }),
			"1.5×",
		);
		expect(
			JSON.parse(localStorage.getItem("gotome.reader.speech") ?? "{}"),
		).toEqual({ rate: 1.5, voice: "en-ada" });
		spoken.said.length = 0;
		await person.click(button);
		await waitFor(() => expect(spoken.said).toHaveLength(2));
		expect(spoken.said[0]).toMatchObject({ voice: "en-ada", rate: 1.5 });
	});

	it("stops reading aloud with the same button and on leaving the reader", async () => {
		const person = userEvent.setup();
		installSpeech([{ name: "Hans", voiceURI: "de-hans", lang: "de-DE" }]);
		vi.spyOn(speechSynthesis, "speak").mockImplementation(() => {});
		withBook("epub", "Persuasion.epub");
		renderApp("/books/book-1/read/file-1");
		expect(await screen.findByText("0%")).toBeInTheDocument();
		const button = screen.getByRole("button", { name: "Read aloud" });
		await waitFor(() => expect(button).toBeEnabled());
		await person.click(button);
		expect(button).toHaveAttribute("aria-pressed", "true");
		await person.click(button);
		expect(button).toHaveAttribute("aria-pressed", "false");
		expect(spoken.cancelled).toBe(1);
		await person.click(button);
		await person.click(screen.getByRole("link", { name: "Back to the book" }));
		await waitFor(() => expect(spoken.cancelled).toBe(2));
	});

	it("follows a page turned while reading aloud and does not go back to the sentence", async () => {
		const person = userEvent.setup();
		installSpeech([{ name: "Hans", voiceURI: "de-hans", lang: "de-DE" }]);
		const said: string[] = [];
		vi.spyOn(speechSynthesis, "speak").mockImplementation((u) => {
			said.push((u as unknown as { text: string }).text);
		});
		withBook("epub", "Persuasion.epub");
		renderApp("/books/book-1/read/file-1");
		expect(await screen.findByText("0%")).toBeInTheDocument();
		const button = screen.getByRole("button", { name: "Read aloud" });
		await waitFor(() => expect(button).toBeEnabled());
		await person.click(button);
		await waitFor(() => expect(said).toEqual(["Satz eins bei 0."]));
		await person.click(screen.getByRole("button", { name: "Page right" }));
		await waitFor(() => expect(said).toEqual(["Satz eins bei 0.", "Satz eins bei 1."]));
		expect(spoken.cancelled).toBeGreaterThan(0);
		expect(button).toHaveAttribute("aria-pressed", "true");
		expect(await screen.findByText("10%")).toBeInTheDocument();
	});

	it("leaves read aloud out where the browser has no voices", async () => {
		installSpeech([]);
		withBook("epub", "Persuasion.epub");
		renderApp("/books/book-1/read/file-1");
		expect(await screen.findByText("0%")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Read aloud" })).toBeNull();
	});

	it("says that read aloud is not for PDFs", async () => {
		installSpeech([{ name: "Hans", voiceURI: "de-hans", lang: "de-DE" }]);
		withBook("pdf", "Persuasion.pdf");
		renderApp("/books/book-1/read/file-1");
		expect(
			await screen.findByText(/^Read aloud is for EPUB, MOBI and AZW3/),
		).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Read aloud" })).toBeNull();
	});

	it("is read from the keyboard: pages, contents, search, text size and the list of keys", async () => {
		const person = userEvent.setup();
		withBook("epub", "Persuasion.epub");
		renderApp("/books/book-1/read/file-1");
		expect(await screen.findByText("0%")).toBeInTheDocument();
		await screen.findByRole("button", { name: "Keys" });
		await waitFor(() =>
			expect(screen.getByRole("button", { name: "Keys" })).toBeEnabled(),
		);

		await person.keyboard(" ");
		expect(await screen.findByText("10%")).toBeInTheDocument();
		await person.keyboard("{PageDown}");
		expect(await screen.findByText("20%")).toBeInTheDocument();
		await person.keyboard("{Shift>} {/Shift}");
		expect(await screen.findByText("10%")).toBeInTheDocument();
		await person.keyboard("{End}");
		expect(await screen.findByText("100%")).toBeInTheDocument();
		await person.keyboard("{Home}");
		expect(await screen.findByText("0%")).toBeInTheDocument();

		await person.keyboard("+");
		expect(ebook.looks.at(-1)).toMatchObject({ fontSize: 110 });
		await person.keyboard("-");
		expect(ebook.looks.at(-1)).toMatchObject({ fontSize: 100 });

		await person.keyboard("c");
		const contents = within(
			screen.getByRole("navigation", { name: "Contents" }),
		);
		expect(contents.getByRole("button", { name: "One" })).toHaveFocus();
		await person.keyboard("{Escape}");
		expect(
			screen.queryByRole("navigation", { name: "Contents" }),
		).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Contents" })).toHaveFocus();

		await person.keyboard("f");
		const words = screen.getByRole("searchbox", {
			name: "Words to look for in the book",
		});
		expect(words).toHaveFocus();
		await person.type(words, "whale{Enter}");
		expect(await screen.findByText("Places found: 2")).toBeInTheDocument();
		await person.click(screen.getByRole("button", { name: "a whale in Two" }));
		expect(await screen.findByText("70%")).toBeInTheDocument();
		await person.click(words);
		await person.keyboard("{Escape}");
		expect(screen.getByRole("button", { name: "Search" })).toHaveFocus();

		await person.keyboard("?");
		const help = within(
			screen.getByRole("dialog", { name: "Keyboard shortcuts" }),
		);
		expect(help.getByText("Show or hide the contents")).toBeInTheDocument();
		expect(help.getAllByText("Space")).toHaveLength(2);
		await person.keyboard("{ArrowRight}");
		expect(screen.getByText("70%")).toBeInTheDocument();
		await person.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	it("reaching the end saves the whole book as read", async () => {
		const person = userEvent.setup();
		withBook("epub", "Persuasion.epub");
		server.progress["book-1"] = {
			ebook: {
				fileId: "file-1",
				locator: "epubcfi(/6/9)",
				fraction: 0.9,
				clientId: "phone",
				updatedAt: "2026-01-02T00:00:00Z",
			},
			finishes: 0,
		};
		renderApp("/books/book-1/read/file-1");
		expect(await screen.findByText("90%")).toBeInTheDocument();
		await person.click(screen.getByRole("button", { name: "Page right" }));
		expect(await screen.findByText("100%")).toBeInTheDocument();
		await waitFor(() =>
			expect(saves().at(-1)).toMatchObject({
				locator: "epubcfi(/6/10)",
				fraction: 1,
			}),
		);
	});

	it("says when a file cannot be read in the browser", async () => {
		withBook("fb2", "Persuasion.fb2");
		renderApp("/books/book-1/read/file-1");
		expect(
			await screen.findByText(/^This file cannot be read in the browser/),
		).toBeInTheDocument();
		expect(ebook.opened).toEqual([]);
	});
});

describe("notifications", () => {
	/** An EventSource the test pushes events through, as the server's stream would. */
	class FakeEventSource {
		static opened: FakeEventSource[] = [];
		listeners = new Map<string, ((e: MessageEvent) => void)[]>();
		closed = false;
		constructor(readonly url: string) {
			FakeEventSource.opened.push(this);
		}
		addEventListener(type: string, listener: (e: MessageEvent) => void) {
			this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
		}
		close() {
			this.closed = true;
		}
		emit(type: string, data: string) {
			for (const listener of this.listeners.get(type) ?? [])
				listener(new MessageEvent(type, { data }));
		}
	}

	beforeEach(() => {
		FakeEventSource.opened = [];
		vi.stubGlobal("EventSource", FakeEventSource);
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels");
	});
	afterEach(() => vi.unstubAllGlobals());

	it("shows a notification the stream announces, without a reload, and marks it read", async () => {
		const person = userEvent.setup();
		renderApp("/");
		expect(
			await screen.findByRole("button", { name: "Notifications, 0 unread" }),
		).toBeInTheDocument();
		const stream = FakeEventSource.opened.at(-1);
		expect(stream?.url).toBe("/api/v1/notifications/stream");

		server.notify();
		stream?.emit("unread", '{"unread":1}');
		const bell = await screen.findByRole("button", {
			name: "Notifications, 1 unread",
		});
		// A screen reader hears of new ones; the count on arrival is not news.
		server.notify({
			id: "note-later",
			data: { action: "fetch", outcomes: { changed: 1 } },
		});
		stream?.emit("unread", '{"unread":2}');
		await screen.findByRole("button", { name: "Notifications, 2 unread" });
		expect(bell.previousElementSibling).toHaveTextContent(
			"Notifications, 2 unread",
		);
		await person.click(bell);
		await person.keyboard("{Escape}");
		expect(
			screen.queryByRole("region", { name: "Notifications" }),
		).not.toBeInTheDocument();
		expect(bell).toHaveFocus();
		await person.click(bell);
		const panel = within(screen.getByRole("region", { name: "Notifications" }));
		expect(
			panel.getByRole("button", {
				name: /^Unread: Editing many books is done/,
			}),
		).toHaveTextContent("Changed: 2 · Failed: 1");
		await person.click(panel.getByRole("button", { name: "Mark all as read" }));
		expect(
			await screen.findByRole("button", { name: "Notifications, 0 unread" }),
		).toBeInTheDocument();
		expect(
			server.requests.find((r) => r.path === "/notifications/read")?.body,
		).toEqual({ all: true });
		expect(
			panel.getByRole("button", { name: /^Editing many books is done/ }),
		).toBeInTheDocument();

		await person.keyboard("{Escape}");
		expect(
			screen.queryByRole("region", { name: "Notifications" }),
		).not.toBeInTheDocument();
	});

	it("goes where a notification points, marking that one read", async () => {
		const person = userEvent.setup();
		server
			.notify({ id: "note-old", readAt: "2026-01-01T00:00:00Z" })
			.notify({ link: "/collections" });
		const { router } = renderApp("/");
		await person.click(
			await screen.findByRole("button", { name: "Notifications, 1 unread" }),
		);
		await person.click(
			screen.getByRole("button", {
				name: /^Unread: Editing many books is done/,
			}),
		);
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/collections"),
		);
		expect(
			server.requests.find((r) => r.path === "/notifications/read")?.body,
		).toEqual({ ids: ["note-2"] });
		expect(
			await screen.findByRole("button", { name: "Notifications, 0 unread" }),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("region", { name: "Notifications" }),
		).not.toBeInTheDocument();
	});
});

describe("the full-text search", () => {
	function withPassages() {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Moby-Dick", {
				files: [
					{
						id: "file-1",
						kind: "ebook",
						format: "epub",
						name: "Moby-Dick.epub",
						size: 1_000_000,
						missing: false,
						drm: false,
						extractState: "done",
					},
				],
			})
			.withBook("Ledger", {
				files: [
					{
						id: "file-2",
						kind: "ebook",
						format: "pdf",
						name: "Ledger.pdf",
						size: 1_000_000,
						missing: false,
						drm: false,
						extractState: "done",
					},
				],
			});
		server.passages = [
			{
				bookId: "book-1",
				hit: {
					fileId: "file-1",
					format: "epub",
					position: 3,
					chapter: "Two",
					offset: 24_000,
					snippet: [
						{ text: "the " },
						{ text: "white", match: true },
						{ text: " " },
						{ text: "whale", match: true },
						{ text: " rose" },
					],
				},
			},
			{
				bookId: "book-2",
				hit: {
					fileId: "file-2",
					format: "pdf",
					position: 0,
					pageFrom: 7,
					pageTo: 8,
					offset: 0,
					snippet: [
						{ text: "a " },
						{ text: "white", match: true },
						{ text: " ledger and a " },
						{ text: "whale", match: true },
					],
				},
			},
		];
	}
	const results = async () =>
		within(await screen.findByRole("region", { name: "Books found" }));
	const saves = () =>
		server.requests.filter(
			(r) => r.method === "PUT" && r.path.includes("/progress/"),
		);

	it("is reached from the header with the words typed there, and keeps query and filters in the address", async () => {
		const person = userEvent.setup();
		withPassages();
		const { router } = renderApp("/");
		await person.type(
			await screen.findByRole("combobox", { name: "Search books" }),
			"white whale",
		);
		await person.click(
			await screen.findByRole("option", {
				name: "Search the text of the books for “white whale”",
			}),
		);

		const found = await results();
		expect(
			await found.findByRole("link", { name: "Moby-Dick" }),
		).toBeInTheDocument();
		expect(found.getByRole("link", { name: "Ledger" })).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/search");
		expect(router.state.location.search).toMatchObject({ q: "white whale" });
		expect(
			screen.getByRole("searchbox", { name: "Words to look for" }),
		).toHaveValue("white whale");
		expect(found.getAllByText("whale")[0]?.tagName).toBe("MARK");
		expect(found.getByText("Two")).toBeInTheDocument();
		expect(found.getByText("Pages 7–8")).toBeInTheDocument();

		const filters = within(
			screen.getByRole("complementary", { name: "Filters" }),
		);
		await person.click(
			await filters.findByRole("checkbox", { name: "PDF (1)" }),
		);
		await waitFor(() =>
			expect(
				found.queryByRole("link", { name: "Moby-Dick" }),
			).not.toBeInTheDocument(),
		);
		expect(router.state.location.search).toMatchObject({
			q: "white whale",
			format: ["pdf"],
		});
		const asked =
			server.requests.filter((r) => r.path.startsWith("/search?")).at(-1)
				?.path ?? "";
		expect(
			new URLSearchParams(asked.slice("/search?".length)).get("filter"),
		).toBe(
			JSON.stringify({ all: [{ field: "format", op: "in", values: ["pdf"] }] }),
		);

		await person.clear(
			screen.getByRole("searchbox", { name: "Words to look for" }),
		);
		await person.type(
			screen.getByRole("searchbox", { name: "Words to look for" }),
			"nothing like it{Enter}",
		);
		expect(
			await screen.findByText("No book's text holds those words."),
		).toBeInTheDocument();
		expect(router.state.location.search).toMatchObject({
			q: "nothing like it",
			format: ["pdf"],
		});
	});

	it("opens a PDF at the page of a passage among its pages, and saves no place until the person moves on", async () => {
		const person = userEvent.setup();
		withPassages();
		const { router } = renderApp("/search?q=ledger");
		await person.click(
			await (await results()).findByRole("link", { name: "Read from here" }),
		);
		expect(router.state.location.pathname).toBe("/books/book-2/read/file-2");
		expect(router.state.location.search).toMatchObject({
			page: 7,
			to: 8,
			find: "white",
		});
		await waitFor(() =>
			expect(screen.getByRole("textbox", { name: "Page number" })).toHaveValue(
				"8",
			),
		);
		await new Promise((r) => setTimeout(r, 800));
		expect(saves()).toEqual([]);
		await person.click(screen.getByRole("button", { name: "Next page" }));
		await waitFor(() => expect(saves()).toHaveLength(1));
		expect(saves()[0]?.body).toMatchObject({ locator: "page:9" });
	});

	it("opens an EPUB at the passage, looked for by its longest word near its text", async () => {
		const person = userEvent.setup();
		withPassages();
		renderApp("/search?q=rose");
		await person.click(
			await (await results()).findByRole("link", { name: "Read from here" }),
		);
		await waitFor(() =>
			expect(ebook.finds).toEqual([
				{ word: "white", passage: "the white whale rose" },
			]),
		);
		expect(ebook.opened.at(-1)?.start).toBeUndefined();
		await waitFor(() => expect(screen.getByText("50%")).toBeInTheDocument());
		await new Promise((r) => setTimeout(r, 800));
		expect(saves()).toEqual([]);
		await person.click(screen.getByRole("button", { name: "Page right" }));
		await waitFor(() => expect(saves()).toHaveLength(1));
		expect(saves()[0]?.body).toMatchObject({ locator: "epubcfi(/6/6)" });
	});
});

describe("the search index", () => {
	it("says how much of the text search knows, and has it read again or the index rebuilt", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels");
		renderApp("/jobs");
		const panel = within(
			await screen.findByRole("region", { name: "Search index" }),
		);
		expect(
			await panel.findByText("Books whose text search knows: 4 of 4."),
		).toBeInTheDocument();

		await person.click(
			panel.getByRole("button", { name: "Read all text again" }),
		);
		expect(
			await panel.findByText(
				/^Books whose text is read again in the background: 4\./,
			),
		).toBeInTheDocument();
		expect(
			await panel.findByText("Books whose text search knows: 0 of 4."),
		).toBeInTheDocument();
		expect(
			server.requests.find((r) => r.path === "/search/reread")?.body,
		).toEqual({});

		await person.click(
			panel.getByRole("button", { name: "Rebuild the index" }),
		);
		expect(
			await panel.findByText(/^The index is built again in the background/),
		).toBeInTheDocument();
		expect(
			await panel.findByText(/^The index is being built again/),
		).toBeInTheDocument();
		expect(
			panel.getByRole("button", { name: "Rebuild the index" }),
		).toBeDisabled();
	});

	it("reads one library's or one book's text again", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Emma", {
				files: [
					{
						id: "file-1",
						kind: "ebook",
						format: "epub",
						name: "Emma.epub",
						size: 10,
						missing: false,
						drm: false,
						extractState: "done",
						hasText: true,
					},
				],
			});
		renderApp("/books/book-1");
		await person.click(
			await screen.findByRole("button", {
				name: "Read the text again for search",
			}),
		);
		expect(
			await screen.findByText(
				/^Books whose text is read again in the background: 1\./,
			),
		).toBeInTheDocument();
		expect(
			server.requests.find((r) => r.path === "/search/reread")?.body,
		).toEqual({ book: "book-1" });

		await person.click(
			screen.getByRole("link", { name: "Back to the library" }),
		);
		await person.click(
			await screen.findByRole("button", {
				name: "Read this library's text again for search",
			}),
		);
		await waitFor(() =>
			expect(
				server.requests.filter((r) => r.path === "/search/reread").at(-1)?.body,
			).toEqual({ library: server.libraries[0]?.id }),
		);
	});

	it("is not offered to a reader", async () => {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Emma");
		renderApp("/books/book-1");
		expect(
			await screen.findByRole("heading", { name: "Emma", level: 1 }),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Read the text again for search" }),
		).not.toBeInTheDocument();
	});
});

describe("the duplicates page", () => {
	function withPairs(role: "editor" | "reader") {
		const file = (id: string, format: string, name: string, size: number) => ({
			id,
			kind: "ebook",
			format,
			name,
			size,
			missing: false,
			drm: false,
			extractState: "done",
		});
		server
			.withAccount("Edith", "a long password", role)
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Emma", { files: [file("f1", "epub", "Emma.epub", 300_000)] })
			.withBook("Emma (print)", {
				files: [file("f2", "pdf", "Emma.pdf", 2_000_000)],
			})
			.withBook("The Complete Austen", {
				files: [file("f3", "epub", "Austen.epub", 5_000_000)],
			})
			.withBook("Persuasion", {
				files: [file("f4", "epub", "Persuasion.epub", 280_000)],
			});
		server
			.withPair("pair-1", "book-1", "book-2", [
				{ kind: "isbn", detail: "9780141439587", score: 0.9 },
				{
					kind: "overlap",
					detail: "jaccard=0.92 a_in_b=0.95 b_in_a=0.94",
					score: 0.95,
				},
			])
			.withPair("pair-2", "book-4", "book-3", [
				{
					kind: "overlap",
					detail: "jaccard=0.18 a_in_b=0.97 b_in_a=0.19",
					score: 0.97,
				},
			]);
		server.pairs.sort((x, y) => y.score - x.score);
	}

	it("says why each pair looks like one, compares them side by side, and keeps both", async () => {
		const person = userEvent.setup();
		withPairs("editor");
		const { router } = renderApp("/");
		await person.click(await screen.findByRole("link", { name: "Duplicates" }));
		const list = within(await screen.findByRole("region", { name: "Pairs" }));
		const emma = within(
			await list.findByRole("listitem", {
				name: "92% text overlap between Emma and Emma (print).",
			}),
		);
		expect(
			list.queryByRole("listitem", { name: /^Persuasion/ }),
		).not.toBeInTheDocument();
		const evidence = within(emma.getByRole("list", { name: "Evidence" }));
		expect(evidence.getByText("The ISBN 9780141439587")).toBeInTheDocument();
		expect(
			evidence.getByText(
				/^Shared text: 92% overlap; 95% of Emma is in Emma \(print\)/,
			),
		).toBeInTheDocument();
		expect(evidence.getAllByText(/^\d+%$/).map((n) => n.textContent)).toEqual([
			"95%",
			"90%",
		]);

		const epub = within(emma.getByRole("article", { name: "Emma (EPUB)" }));
		const pdf = within(emma.getByRole("article", { name: "Emma (print) (PDF)" }));
		expect(
			await epub.findByText("EPUB · 300 KB — Emma.epub"),
		).toBeInTheDocument();
		expect(
			await pdf.findByText("PDF · 2 MB — Emma.pdf"),
		).toBeInTheDocument();
		expect(epub.getAllByText("(differs from the other book)").length).toBeGreaterThan(0);
		expect(
			epub.getByRole("button", { name: "Keep this one: Emma (EPUB)" }),
		).toHaveAccessibleDescription(
			"Emma (print) (PDF) goes: its files to the trash, from where they can be restored; everyone's status, places read and shelves move to this book.",
		);

		await person.selectOptions(
			screen.getByRole("combobox", { name: "Evidence" }),
			"overlap",
		);
		expect(router.state.location.search).toMatchObject({ kind: "overlap" });

		await person.click(screen.getByRole("button", { name: "Contained in" }));
		const omnibus = within(
			await list.findByRole("listitem", {
				name: "Persuasion is 97% contained in The Complete Austen.",
			}),
		);
		expect(
			list.queryByRole("listitem", { name: /^92% text overlap/ }),
		).not.toBeInTheDocument();
		expect(omnibus.getByText("Score 97%")).toBeInTheDocument();
		expect(router.state.location.search).toMatchObject({ contained: true });

		await person.selectOptions(
			screen.getByRole("combobox", { name: "Evidence" }),
			"isbn",
		);
		expect(
			await list.findByText("No book holds another's text."),
		).toBeInTheDocument();
		await person.selectOptions(
			screen.getByRole("combobox", { name: "Evidence" }),
			"",
		);

		await person.click(
			within(
				await list.findByRole("listitem", { name: /^Persuasion/ }),
			).getByRole("button", { name: "Keep both" }),
		);
		await waitFor(() =>
			expect(
				list.queryByRole("listitem", { name: /^Persuasion/ }),
			).not.toBeInTheDocument(),
		);
		expect(server.pairs.find((p) => p.id === "pair-2")?.state).toBe(
			"kept_both",
		);
		await person.click(screen.getByRole("button", { name: "Kept both" }));
		expect(
			await list.findByRole("listitem", { name: /^Persuasion/ }),
		).toBeInTheDocument();
		expect(router.state.location.search).toMatchObject({ state: "kept_both" });
		expect(router.state.location.search).not.toHaveProperty("contained");
	});

	it("shows a reader the pairs but no way to decide", async () => {
		withPairs("reader");
		renderApp("/duplicates");
		const list = within(await screen.findByRole("region", { name: "Pairs" }));
		expect(
			await list.findAllByRole("article", { name: /^Emma/ }),
		).toHaveLength(2);
		expect(
			list.queryByRole("button", { name: "Keep both" }),
		).not.toBeInTheDocument();
		expect(
			list.queryByRole("button", { name: /^Keep this one/ }),
		).not.toBeInTheDocument();
	});
});

describe("the trash", () => {
	const file = {
		id: "file-1",
		kind: "ebook",
		format: "epub",
		name: "Emma.epub",
		size: 300_000,
		missing: false,
		drm: false,
		extractState: "done",
	};

	it("takes a file out of its book, and puts it back", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Emma", { files: [file] });
		renderApp("/books/book-1");
		await person.click(
			await screen.findByRole("button", {
				name: "Move Emma.epub to the trash",
			}),
		);
		await waitFor(() =>
			expect(
				screen.queryByRole("button", { name: "Move Emma.epub to the trash" }),
			).not.toBeInTheDocument(),
		);
		expect(
			server.requests.some(
				(r) => r.method === "POST" && r.path === "/files/file-1/trash",
			),
		).toBe(true);

		await person.click(screen.getByRole("link", { name: "Trash" }));
		const item = within(
			await screen.findByRole("listitem", { name: "Emma.epub" }),
		);
		expect(item.getByRole("link", { name: "Emma" })).toHaveAttribute(
			"href",
			"/books/book-1",
		);
		expect(
			item.getByText(/^Trashed on .* by Edith\. Deleted for good on /),
		).toBeInTheDocument();
		// Deleting for good is an administrator's.
		expect(
			item.queryByRole("button", { name: "Delete now" }),
		).not.toBeInTheDocument();
		await person.click(item.getByRole("button", { name: "Restore" }));
		expect(await screen.findByText("The trash is empty.")).toBeInTheDocument();
		expect(server.books[0]?.files).toHaveLength(1);
	});

	it("lets an administrator delete for good, after saying so twice", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Ada", "a long password", "admin")
			.signedInAs("Ada")
			.withLibrary("Novels")
			.withBook("Emma", { files: [file] });
		renderApp("/books/book-1");
		await person.click(
			await screen.findByRole("button", {
				name: "Move Emma.epub to the trash",
			}),
		);
		await waitFor(() => expect(server.trashed).toHaveLength(1));
		await person.click(screen.getByRole("link", { name: "Trash" }));
		const item = within(
			await screen.findByRole("listitem", { name: "Emma.epub" }),
		);
		await person.click(item.getByRole("button", { name: "Delete now" }));
		expect(server.trashed).toHaveLength(1);
		await person.click(item.getByRole("button", { name: "Delete for good" }));
		expect(await screen.findByText("The trash is empty.")).toBeInTheDocument();
		expect(server.books[0]?.files).toHaveLength(0);
	});

	it("is not offered in a library GOtome does not write to", async () => {
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Shelf", { mode: "external", writable: false })
			.withBook("Emma", { files: [file] });
		renderApp("/books/book-1");
		expect(
			await screen.findByRole("heading", { name: "Emma", level: 1 }),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Move Emma.epub to the trash" }),
		).not.toBeInTheDocument();
	});
});

describe("fixing EPUBs for e-readers", () => {
	const heavy = () => ({
		id: "tower",
		kind: "ebook" as const,
		format: "epub",
		name: "Schwalbenturm.epub",
		size: 5_000_000,
		missing: false,
		drm: false,
		extractState: "done" as const,
		ereader: {
			findings: ["large-document" as const, "large-fonts" as const],
			largestDocument: 1_280_000,
			fonts: 8,
			fontBytes: 3_500_000,
			largestImage: 0,
			imageWidth: 0,
			imageHeight: 0,
			missingResources: [],
			malformedDocuments: [],
			brokenTocEntries: [],
		},
	});

	it("fixes one finding of a file from the book's page", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Der Schwalbenturm", { files: [heavy()] });
		renderApp("/books/book-1");
		const files = within(await screen.findByRole("region", { name: "Files" }));
		expect(
			await files.findByRole("button", {
				name: "Split into chapters in Schwalbenturm.epub",
			}),
		).toBeInTheDocument();
		await person.click(
			files.getByRole("button", {
				name: "Remove the fonts in Schwalbenturm.epub",
			}),
		);
		expect(
			await files.findByText(
				"Fixed. The file as it was is in the trash, from where it can be restored beside this one.",
			),
		).toBeInTheDocument();
		expect(server.fixes).toEqual([
			{ file: "tower", findings: ["large-fonts"] },
		]);
		await waitFor(() =>
			expect(
				files.queryByText("8 embedded fonts take 3.5 MB"),
			).not.toBeInTheDocument(),
		);
		expect(
			files.getByText(
				"One chapter file holds 1.3 MB, which an e-reader lays out at once",
			),
		).toBeInTheDocument();
	});

	it("converts a Kindle file to an EPUB from the book's page", async () => {
		const person = userEvent.setup();
		const kindle = {
			id: "tower-kindle",
			kind: "ebook" as const,
			format: "azw3",
			name: "Schwalbenturm.azw3",
			size: 900_000,
			missing: false,
			drm: false,
			extractState: "done" as const,
		};
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Der Schwalbenturm", { files: [kindle] });
		renderApp("/books/book-1");
		const files = within(await screen.findByRole("region", { name: "Files" }));
		await person.click(
			await files.findByRole("button", {
				name: "Convert Schwalbenturm.azw3 to an EPUB",
			}),
		);
		expect(server.conversions).toEqual(["tower-kindle"]);
		expect(
			await files.findByRole("button", {
				name: "Move Schwalbenturm.epub to the trash",
			}),
		).toBeInTheDocument();
		expect(
			files.queryByRole("button", {
				name: "Convert Schwalbenturm.epub to an EPUB",
			}),
		).not.toBeInTheDocument();
	});

	it("offers no conversion to a reader or for a protected Kindle file", async () => {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Der Schwalbenturm", {
				files: [
					{
						id: "k1",
						kind: "ebook" as const,
						format: "mobi",
						name: "Turm.mobi",
						size: 1000,
						missing: false,
						drm: false,
						extractState: "done" as const,
					},
				],
			});
		renderApp("/books/book-1");
		const files = within(await screen.findByRole("region", { name: "Files" }));
		await files.findByText("Turm.mobi");
		expect(
			files.queryByRole("button", { name: /^Convert / }),
		).not.toBeInTheDocument();
	});

	it("offers to shrink the fonts to the characters the book uses beside removing them", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Der Schwalbenturm", { files: [heavy()] });
		renderApp("/books/book-1");
		const files = within(await screen.findByRole("region", { name: "Files" }));
		expect(
			await files.findByRole("button", {
				name: "Remove the fonts in Schwalbenturm.epub",
			}),
		).toBeInTheDocument();
		await person.click(
			files.getByRole("button", {
				name: "Shrink the fonts in Schwalbenturm.epub",
			}),
		);
		expect(server.fixes).toEqual([
			{ file: "tower", findings: ["subset-fonts"] },
		]);
		await waitFor(() =>
			expect(
				files.queryByText("8 embedded fonts take 3.5 MB"),
			).not.toBeInTheDocument(),
		);
	});

	it("names broken chapter files and a broken table of contents and repairs them", async () => {
		const person = userEvent.setup();
		const file = {
			...heavy(),
			ereader: {
				...heavy().ereader,
				findings: ["malformed-document" as const, "broken-toc" as const],
				malformedDocuments: ["OEBPS/a.xhtml", "OEBPS/b.xhtml"],
				brokenTocEntries: ["OEBPS/gone.xhtml"],
			},
		};
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Der Schwalbenturm", { files: [file] });
		renderApp("/books/book-1");
		const files = within(await screen.findByRole("region", { name: "Files" }));
		expect(
			await files.findByText(
				"Chapter files that are not well-formed XHTML, which some readers refuse: 2",
			),
		).toBeInTheDocument();
		expect(
			files.getByText("Entries of the table of contents that lead nowhere: 1"),
		).toBeInTheDocument();
		await person.click(
			files.getByRole("button", {
				name: "Repair the table of contents in Schwalbenturm.epub",
			}),
		);
		expect(server.fixes).toEqual([{ file: "tower", findings: ["broken-toc"] }]);
		await waitFor(() =>
			expect(
				files.queryByText(
					"Entries of the table of contents that lead nowhere: 1",
				),
			).not.toBeInTheDocument(),
		);
		expect(
			files.getByRole("button", {
				name: "Repair the chapter files in Schwalbenturm.epub",
			}),
		).toBeInTheDocument();
	});

	it("offers no fix where the file cannot be changed", async () => {
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Shelf", { mode: "external", writable: false })
			.withBook("Der Schwalbenturm", { files: [heavy()] });
		renderApp("/books/book-1");
		const files = within(await screen.findByRole("region", { name: "Files" }));
		expect(files.getByText("May be slow on e-readers:")).toBeInTheDocument();
		expect(
			files.queryByRole("button", { name: /in Schwalbenturm\.epub$/ }),
		).not.toBeInTheDocument();
	});

	it("fixes every book of a list as a bulk change", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Der Schwalbenturm", { files: [heavy()] })
			.withBook("Emma");
		const { router } = renderApp("/");
		await person.click(
			await screen.findByRole("button", { name: "Select books" }),
		);
		await person.click(
			screen.getByRole("button", { name: "Select every book that matches" }),
		);
		await person.selectOptions(
			screen.getByRole("combobox", { name: "Fix for e-readers" }),
			"Everything found",
		);
		await waitFor(() =>
			expect(router.state.location.pathname).toMatch(/^\/bulk\//),
		);
		expect(
			server.requests.find(
				(r) => r.method === "POST" && r.path === "/books/bulk",
			)?.body,
		).toMatchObject({
			action: "fix",
			findings: [
				"large-document",
				"subset-fonts",
				"large-image",
				"missing-resources",
				"malformed-document",
				"broken-toc",
			],
		});
		expect(
			await screen.findByRole("heading", {
				name: "Fixing EPUBs for e-readers",
			}),
		).toBeInTheDocument();
		expect(server.books[0]?.files[0]?.ereader?.findings).toEqual([]);
	});
});

describe("merging books", () => {
	it("keeps one book with the values picked, and leads the other's address to it", async () => {
		const person = userEvent.setup();
		const file = (id: string, format: string, name: string) => ({
			id,
			kind: "ebook",
			format,
			name,
			size: 1000,
			missing: false,
			drm: false,
			extractState: "done",
		});
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Emma", { files: [file("f1", "epub", "Emma.epub")] })
			.withBook("Emma: A Novel", { files: [file("f2", "pdf", "Emma.pdf")] })
			.withPair("pair-1", "book-1", "book-2", [
				{ kind: "title_author", detail: "emma / austen", score: 0.75 },
			]);
		const { router } = renderApp("/duplicates");
		const pair = within(
			await screen.findByRole("listitem", {
				name: "Emma and Emma: A Novel have the same title and author.",
			}),
		);
		await person.click(pair.getByRole("button", { name: "Merge…" }));
		const form = within(
			await pair.findByRole("form", { name: "Merge the two books" }),
		);
		expect(form.getByRole("radio", { name: "Emma, files: 1" })).toBeChecked();
		const title = within(form.getByRole("radiogroup", { name: "Title" }));
		await person.click(title.getByRole("radio", { name: "Emma: A Novel" }));
		await person.click(form.getByRole("button", { name: "Merge into Emma" }));

		await waitFor(() =>
			expect(
				screen.queryByRole("listitem", {
					name: /have the same title and author/,
				}),
			).not.toBeInTheDocument(),
		);
		const sent = server.requests.find((r) => r.path === "/books/book-1/merge");
		expect(sent?.body).toEqual({ from: "book-2", take: ["title"] });

		await router.navigate({
			to: "/books/$bookId",
			params: { bookId: "book-2" },
		});
		expect(
			await screen.findByRole("heading", { name: "Emma: A Novel", level: 1 }),
		).toBeInTheDocument();
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/books/book-1"),
		);
	});
});

describe("replacing and keeping both", () => {
	const file = (id: string, format: string, name: string) => ({
		id,
		kind: "ebook",
		format,
		name,
		size: 1000,
		missing: false,
		drm: false,
		extractState: "done",
	});
	function withEmmas() {
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Emma", { files: [file("f1", "epub", "Emma.epub")] })
			.withBook("Emma (scan)", { files: [file("f2", "pdf", "Emma.pdf")] })
			.withPair("pair-1", "book-1", "book-2", [
				{ kind: "title_author", detail: "emma / austen", score: 0.75 },
			]);
	}
	const pairItem = async () =>
		within(
			await screen.findByRole("listitem", {
				name: "Emma and Emma (scan) have the same title and author.",
			}),
		);

	it("keeps one book's file and trashes the other's, which the trash can bring back", async () => {
		const person = userEvent.setup();
		withEmmas();
		renderApp("/duplicates");
		const pair = await pairItem();
		await person.click(
			pair.getByRole("button", { name: "Keep this one: Emma (EPUB)" }),
		);
		await waitFor(() =>
			expect(
				screen.queryByRole("listitem", {
					name: /have the same title and author/,
				}),
			).not.toBeInTheDocument(),
		);
		expect(
			server.requests.find((r) => r.path === "/duplicates/pair-1/replace")
				?.body,
		).toEqual({ keep: "book-1" });

		await person.click(screen.getByRole("link", { name: "Trash" }));
		const trashed = within(
			await screen.findByRole("listitem", { name: "Emma.pdf" }),
		);
		expect(trashed.getByRole("link", { name: "Emma" })).toHaveAttribute(
			"href",
			"/books/book-1",
		);
	});

	it("calls two recordings by other narrators that, offers no merge and links them", async () => {
		const person = userEvent.setup();
		withEmmas();
		server.pairs[0]!.narrators = [["Helen Marsh"], ["Kira Vogt"]];
		renderApp("/duplicates");
		const pair = within(
			await screen.findByRole("listitem", {
				name: "Emma is read by Helen Marsh, Emma (scan) by Kira Vogt: the same book, another narrator.",
			}),
		);
		expect(pair.queryByRole("button", { name: "Merge" })).not.toBeInTheDocument();
		await person.click(pair.getByRole("button", { name: "Link as other recordings" }));
		await waitFor(() =>
			expect(
				server.requests.find((r) => r.path === "/duplicates/pair-1/state")?.body,
			).toEqual({ state: "kept_both", relation: "recording" }),
		);
	});

	it("offers to link an ebook and its audiobook that no merge can join", async () => {
		const person = userEvent.setup();
		withEmmas();
		server.pairs[0]!.formats = { ebookId: "book-1", sameLibrary: false };
		renderApp("/duplicates");
		const pair = within(
			await screen.findByRole("listitem", {
				name: "Emma and Emma (scan) are the ebook and the audiobook of one book, in different libraries.",
			}),
		);
		await person.click(pair.getByRole("button", { name: "Link as ebook and audiobook" }));
		await waitFor(() =>
			expect(
				server.requests.find((r) => r.path === "/duplicates/pair-1/state")?.body,
			).toEqual({ state: "kept_both", relation: "format" }),
		);
	});

	it("splits a joined book again from its page", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Novels")
			.withBook("Emma", { joins: [{ id: "join-1", title: "Emma (audio)", joinedAt: "2026-01-02T00:00:00Z" }] });
		renderApp("/books/book-1");
		expect(await screen.findByText("Emma (audio) was made one with this book.")).toBeInTheDocument();
		await person.click(screen.getByRole("button", { name: "Split them again" }));
		await waitFor(() =>
			expect(server.requests.some((r) => r.path === "/joins/join-1/undo")).toBe(true),
		);
	});

	it("lists the other recordings on a book's page with their narrators", async () => {
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Audio")
			.withBook("Emma", {
				recordings: [{ id: "book-2", title: "Emma", narrators: ["Kira Vogt"] }],
			});
		renderApp("/books/book-1");
		const section = within(await screen.findByRole("region", { name: "Other recordings" }));
		expect(section.getByRole("link", { name: "Emma" })).toHaveAttribute("href", "/books/book-2");
		expect(section.getByText(/Read by Kira Vogt/)).toBeInTheDocument();
	});

	it("says at the button why keeping one failed, and lets it be tried again", async () => {
		const person = userEvent.setup();
		withEmmas();
		const refusal =
			"GOtome cannot write to /books/.trash now (permission denied). If its mount was made read-only, mount it writable again; otherwise the app's user 10001 needs write access to it. The Libraries page says more.";
		server.replaceRefused = refusal;
		renderApp("/duplicates");
		const pair = await pairItem();
		const scan = within(pair.getByRole("article", { name: "Emma (scan) (PDF)" }));
		const keep = scan.getByRole("button", {
			name: "Keep this one: Emma (scan) (PDF)",
		});
		await person.click(keep);
		expect(await scan.findByRole("alert")).toHaveTextContent(refusal);
		expect(keep).toBeEnabled();
		expect(server.pairs[0]?.state).toBe("open");

		server.replaceRefused = undefined;
		await person.click(keep);
		await waitFor(() => expect(server.pairs[0]?.state).toBe("replaced"));
	});

	it("merges without trashing where GOtome does not write to the library", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Shelf", { mode: "external", writable: false })
			.withBook("Emma", { files: [file("f1", "epub", "Emma.epub")] })
			.withBook("Emma (scan)", { files: [file("f2", "pdf", "Emma.pdf")] })
			.withPair("pair-1", "book-1", "book-2", [
				{ kind: "title_author", detail: "emma / austen", score: 0.75 },
			]);
		renderApp("/duplicates");
		const pair = await pairItem();
		const keep = pair.getByRole("button", { name: "Keep this one: Emma (EPUB)" });
		expect(keep).toHaveAccessibleDescription(/^GOtome does not move files in this library/);
		await person.click(keep);
		await waitFor(() => expect(server.pairs[0]?.state).toBe("merged"));
		expect(
			server.requests.find((r) => r.path === "/books/book-1/merge")?.body,
		).toEqual({ from: "book-2", take: [] });
		expect(
			server.requests.some((r) => r.path === "/duplicates/pair-1/replace"),
		).toBe(false);
	});

	it("keeps both as another edition", async () => {
		const person = userEvent.setup();
		withEmmas();
		renderApp("/duplicates");
		const pair = await pairItem();
		await person.selectOptions(
			pair.getByRole("combobox", { name: "Link them as" }),
			"edition",
		);
		await person.click(pair.getByRole("button", { name: "Keep both" }));
		await waitFor(() => expect(server.pairs[0]?.state).toBe("kept_both"));
		expect(
			server.requests.find((r) => r.path === "/duplicates/pair-1/state")?.body,
		).toEqual({ state: "kept_both", relation: "edition" });
	});
});

describe("similar books", () => {
	it("shows the books most like one on its page, each leading to its own", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Emma", {
				contributors: [{ name: "Jane Austen", role: "author" }],
			})
			.withBook("Persuasion", {
				contributors: [{ name: "Jane Austen", role: "author" }],
			})
			.withBook("Cranford", {
				contributors: [{ name: "Elizabeth Gaskell", role: "author" }],
			});
		server.similar["book-1"] = ["book-3", "book-2"];
		const { router } = renderApp("/books/book-1");

		const rail = within(
			await screen.findByRole("region", { name: "Similar books" }),
		);
		const links = rail.getAllByRole("link");
		expect(links.map((l) => l.textContent)).toEqual([
			"CranfordCranfordElizabeth Gaskell",
			"PersuasionPersuasionJane Austen",
		]);
		await person.click(rail.getByRole("link", { name: /Persuasion/ }));
		expect(
			await screen.findByRole("heading", { name: "Persuasion", level: 1 }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/books/book-2");
		// Persuasion has no similar books yet: no empty heading.
		expect(
			screen.queryByRole("region", { name: "Similar books" }),
		).not.toBeInTheDocument();
	});
});

describe("reviews shared with others on the server", () => {
	beforeEach(() => {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Emma", { contributors: [{ name: "Jane Austen", role: "author" }] });
		server.sharedReviews = [
			{ bookId: "book-1", author: "Anna", stars: 4, body: "A sharp comedy of manners." },
			{ bookId: "book-1", author: "Bert", stars: 2, body: "Too much tea." },
		];
	});

	it("shows what others share with the mean of their stars, and a link to a person", async () => {
		const person = userEvent.setup();
		renderApp("/books/book-1");

		const section = within(await screen.findByRole("region", { name: "Reviews" }));
		expect(await section.findByText("3.0 of 5 stars, rated by 2 on this server")).toBeInTheDocument();
		expect(section.getByText("A sharp comedy of manners.")).toBeInTheDocument();
		await person.click(section.getByRole("link", { name: "Anna" }));
		expect(
			await screen.findByRole("heading", { name: "Reviews by Anna", level: 1 }),
		).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Emma" })).toBeInTheDocument();
	});

	it("saves the person's review, which can be kept private", async () => {
		const person = userEvent.setup();
		renderApp("/books/book-1");

		await person.type(await screen.findByLabelText("Your review"), "Mine alone.");
		expect(
			screen.getByText(/Only you see this review while you share nothing/),
		).toBeInTheDocument();
		await person.click(screen.getByRole("checkbox", { name: "Keep this review private" }));
		await person.click(screen.getByRole("button", { name: "Save review" }));
		await waitFor(() =>
			expect(server.ownReviews["book-1"]).toEqual({ body: "Mine alone.", private: true }),
		);
		expect(await screen.findByDisplayValue("Mine alone.")).toBeInTheDocument();
	});

	it("is switched on from the profile, off until then", async () => {
		const person = userEvent.setup();
		renderApp("/profile");

		const toggle = await screen.findByRole("switch", {
			name: "Share my ratings and reviews with others on this server",
		});
		expect(toggle).toHaveAttribute("aria-checked", "false");
		await person.click(toggle);
		await waitFor(() => expect(server.sharing).toBe(true));
		expect(toggle).toHaveAttribute("aria-checked", "true");
	});

	it("says a person who shares nothing is not there", async () => {
		renderApp("/people/Nobody");

		expect(
			await screen.findByText("This person shares no reviews with you."),
		).toBeInTheDocument();
	});
});

describe("notifications of what happens in the libraries", () => {
	beforeEach(() => {
		vi.stubGlobal("EventSource", undefined);
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels");
	});
	afterEach(() => vi.unstubAllGlobals());

	it("words one event by its book and several by their count", async () => {
		const person = userEvent.setup();
		server
			.notify({
				kind: "books.added",
				data: { library: "Novels", count: 3 },
				link: "/?library=lib-1",
			})
			.notify({
				kind: "wish.fulfilled",
				data: { title: "Emma" },
				link: "/books/book-1",
			})
			.notify({
				kind: "duplicates.found",
				data: { count: 4 },
				link: "/duplicates",
			})
			.notify({
				kind: "files.unreadable",
				data: { file: "Torn.epub", title: "Torn" },
				link: "/books/book-2",
			});
		renderApp("/");
		await person.click(
			await screen.findByRole("button", { name: "Notifications, 4 unread" }),
		);
		const panel = within(screen.getByRole("region", { name: "Notifications" }));
		expect(
			panel.getByRole("button", { name: /^Unread: New books in Novels/ }),
		).toHaveTextContent("3 books were added.");
		expect(
			panel.getByRole("button", { name: /^Unread: A wish came in/ }),
		).toHaveTextContent("Emma is in the library now.");
		expect(
			panel.getByRole("button", { name: /^Unread: Possible duplicates/ }),
		).toHaveTextContent("4 new pairs to look at.");
		expect(
			panel.getByRole("button", { name: /^Unread: A file could not be read/ }),
		).toHaveTextContent("Torn.epub, of Torn.");
	});

	it("lets a person choose what they are told of on their profile", async () => {
		const person = userEvent.setup();
		renderApp("/profile");
		const section = within(
			await screen.findByRole("region", { name: "Notifications" }),
		);
		const books = await section.findByRole("checkbox", {
			name: "New books in a library",
		});
		expect(books).toBeChecked();
		expect(
			section.getByRole("checkbox", { name: "A book on my wishlist arrives" }),
		).toBeChecked();
		expect(
			section.queryByRole("checkbox", { name: "New possible duplicates" }),
		).not.toBeInTheDocument();

		await person.click(books);
		await waitFor(() => expect(books).not.toBeChecked());
		expect(
			server.requests.find(
				(r) => r.method === "PUT" && r.path === "/me/notification-settings",
			)?.body,
		).toEqual({
			kinds: [{ kind: "books.added", app: false }],
		});
	});
});

describe("following authors and series", () => {
	beforeEach(() => {
		vi.stubGlobal("EventSource", undefined);
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Eislotus", {
				contributors: [{ name: "Grimm, Liza", role: "author" }],
				series: "Die Götter",
				seriesIndex: 1,
			});
	});
	afterEach(() => vi.unstubAllGlobals());

	it("follows a book's author from its page, and stops again", async () => {
		const person = userEvent.setup();
		renderApp("/books/book-1");
		const author = await screen.findByRole("button", { name: "Grimm, Liza" });
		expect(author).toHaveAttribute("aria-pressed", "false");
		await person.click(author);
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: "✓ Grimm, Liza" }),
			).toHaveAttribute("aria-pressed", "true"),
		);
		expect(
			server.requests.find((r) => r.method === "POST" && r.path === "/trackers")
				?.body,
		).toEqual({
			kind: "author",
			name: "Grimm, Liza",
		});
		expect(
			screen.getByRole("button", { name: "Series Die Götter" }),
		).toHaveAttribute("aria-pressed", "false");

		await person.click(screen.getByRole("button", { name: "✓ Grimm, Liza" }));
		await waitFor(() => expect(server.trackers).toHaveLength(0));
		expect(
			await screen.findByRole("button", { name: "Grimm, Liza" }),
		).toHaveAttribute("aria-pressed", "false");
	});

	it("knows an author it follows in the other order of the name", async () => {
		server.trackers = [
			{
				id: "tracker-1",
				kind: "author",
				name: "Liza Grimm",
				createdAt: "2026-01-02T00:00:00Z",
			},
		];
		renderApp("/books/book-1");
		expect(
			await screen.findByRole("button", { name: "✓ Grimm, Liza" }),
		).toHaveAttribute("aria-pressed", "true");
	});

	it("lists what the person follows and its new books, and follows by name", async () => {
		const person = userEvent.setup();
		server.trackers = [
			{
				id: "tracker-1",
				kind: "author",
				name: "Liza Grimm",
				createdAt: "2026-01-02T00:00:00Z",
				polledAt: "2026-01-03T00:00:00Z",
			},
		];
		server.releases.upcoming = [
			{
				id: "r-1",
				title: "Feuerlotus",
				authors: ["Liza Grimm"],
				series: "Die Götter",
				seriesIndex: 2,
				date: "2026-11-03",
				precision: "day",
				source: "hardcover",
				following: { kind: "author", name: "Liza Grimm" },
				inLibrary: false,
			},
			{
				id: "r-2",
				title: "Ohne Tag",
				authors: ["Liza Grimm"],
				source: "openlibrary",
				following: { kind: "author", name: "Liza Grimm" },
				inLibrary: true,
			},
		];
		server.releases.recent = [];
		renderApp("/");
		await person.click(await screen.findByRole("link", { name: "New books" }));

		const coming = within(
			await screen.findByRole("region", { name: "Coming" }),
		);
		const card = (await coming.findByText("Feuerlotus")).closest("li");
		expect(card).toHaveTextContent("Die Götter #2");
		expect(card).toHaveTextContent(
			new Intl.DateTimeFormat(undefined, {
				dateStyle: "medium",
				timeZone: "UTC",
			}).format(new Date("2026-11-03T00:00:00Z")),
		);
		expect(card).not.toHaveTextContent("In your library");
		const undated = coming.getByText("Ohne Tag").closest("li");
		expect(undated).toHaveTextContent("Date not known");
		expect(undated).toHaveTextContent("In your library");
		expect(
			within(
				screen.getByRole("region", { name: "Out in the last year" }),
			).getByText("No book came out in the last year."),
		).toBeInTheDocument();

		const following = within(
			screen.getByRole("region", { name: "You follow" }),
		);
		expect(following.getByText("Liza Grimm")).toBeInTheDocument();
		await person.selectOptions(
			following.getByRole("combobox", { name: "What" }),
			"series",
		);
		await person.type(
			following.getByRole("textbox", { name: "Name" }),
			"Die Götter",
		);
		await person.click(following.getByRole("button", { name: "Follow" }));
		expect(await following.findByText("Die Götter")).toBeInTheDocument();
		expect(server.trackers.at(-1)).toMatchObject({
			kind: "series",
			name: "Die Götter",
		});

		await person.click(
			following.getByRole("button", { name: "Stop following Liza Grimm" }),
		);
		await waitFor(() =>
			expect(following.queryByText("Liza Grimm")).not.toBeInTheDocument(),
		);
	});

	it("follows a feed with its filters, says why one stopped, and lists what matched", async () => {
		const person = userEvent.setup();
		server.feeds = [
			{
				id: "feed-1",
				url: "https://publisher.example/feed.xml",
				title: "Publisher News",
				keywords: ["dragon"],
				authors: [],
				failures: 8,
				lastError: "not an RSS or Atom feed: the document is <html>",
				createdAt: "2026-01-02T00:00:00Z",
			},
		];
		server.feedItems = [
			{
				feedId: "feed-1",
				feed: "Publisher News",
				title: "Dragon Summer",
				link: "https://publisher.example/dragon-summer",
				authors: ["Sam Other"],
				seenAt: "2026-01-02T00:00:00Z",
			},
		];
		renderApp("/releases");

		const feeds = within(await screen.findByRole("region", { name: "Feeds" }));
		expect(await feeds.findByText("Publisher News")).toBeInTheDocument();
		expect(feeds.getByText("Naming dragon")).toBeInTheDocument();
		expect(
			feeds.getByText(
				"Stopped after 8 failures in a row: not an RSS or Atom feed: the document is <html>.",
			),
		).toBeInTheDocument();
		await person.click(feeds.getByRole("button", { name: "Try again" }));
		await waitFor(() =>
			expect(
				feeds.queryByRole("button", { name: "Try again" }),
			).not.toBeInTheDocument(),
		);

		await person.type(
			feeds.getByRole("textbox", { name: "Feed address" }),
			"https://author.example/atom",
		);
		await person.type(
			feeds.getByRole("textbox", { name: "Words" }),
			"novel, , spring",
		);
		await person.type(
			feeds.getByRole("textbox", { name: "Authors" }),
			"Devlin, Gerald; Liza Grimm",
		);
		await person.click(feeds.getByRole("button", { name: "Follow the feed" }));
		expect(
			await feeds.findByText("https://author.example/atom"),
		).toBeInTheDocument();
		expect(
			server.requests.find((r) => r.method === "POST" && r.path === "/feeds")
				?.body,
		).toEqual({
			url: "https://author.example/atom",
			keywords: ["novel", "spring"],
			authors: ["Devlin, Gerald", "Liza Grimm"],
		});
		expect(
			feeds.getByText(
				"Naming novel, spring · By Devlin, Gerald; Liza Grimm",
			),
		).toBeInTheDocument();

		const items = within(
			screen.getByRole("region", { name: "From your feeds" }),
		);
		const link = items.getByRole("link", { name: "Dragon Summer" });
		expect(link).toHaveAttribute(
			"href",
			"https://publisher.example/dragon-summer",
		);
		expect(link).toHaveAttribute("rel", "noopener noreferrer");

		await person.click(
			feeds.getByRole("button", { name: "Stop following Publisher News" }),
		);
		await waitFor(() =>
			expect(server.feeds.map((f) => f.id)).toEqual(["feed-2"]),
		);
	});

	it("words a new item of a feed by its title, and several by their count", async () => {
		const person = userEvent.setup();
		server
			.notify({
				kind: "feed.item",
				data: { title: "Dragon Summer", feed: "Publisher News" },
				link: "/releases",
			})
			.notify({ kind: "feed.item", data: { count: 3 }, link: "/releases" });
		renderApp("/");
		await person.click(
			await screen.findByRole("button", { name: "Notifications, 2 unread" }),
		);
		const panel = within(screen.getByRole("region", { name: "Notifications" }));
		const told = panel.getAllByRole("button", {
			name: /^Unread: New in a feed you follow/,
		});
		expect(told.map((b) => b.textContent)).toEqual([
			expect.stringContaining("3 new items in the feeds you follow."),
			expect.stringContaining("Dragon Summer, in Publisher News."),
		]);
	});

	it("words a new book by its title and date, and several by their count", async () => {
		const person = userEvent.setup();
		server
			.notify({
				kind: "release.announced",
				data: {
					title: "Feuerlotus",
					authors: "Liza Grimm",
					subject: "Liza Grimm",
					date: "2026-11-01",
					precision: "month",
				},
				link: "/releases",
			})
			.notify({ kind: "release.out", data: { count: 2 }, link: "/releases" });
		renderApp("/");
		await person.click(
			await screen.findByRole("button", { name: "Notifications, 2 unread" }),
		);
		const panel = within(screen.getByRole("region", { name: "Notifications" }));
		const month = new Intl.DateTimeFormat(undefined, {
			month: "long",
			year: "numeric",
			timeZone: "UTC",
		}).format(new Date("2026-11-01T00:00:00Z"));
		expect(
			panel.getByRole("button", { name: /^Unread: A new book is announced/ }),
		).toHaveTextContent(`Feuerlotus by Liza Grimm, ${month}.`);
		expect(
			panel.getByRole("button", { name: /^Unread: A book is out/ }),
		).toHaveTextContent("2 books of what you follow came out.");
	});
});

describe("an author's and a series' pages", () => {
	beforeEach(() => {
		vi.stubGlobal("EventSource", undefined);
		const by = [{ name: "Liza Grimm", role: "author" as const }];
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Zweiter", {
				contributors: by,
				series: "Die Götter",
				seriesIndex: 2,
				reading: { status: "completed" },
			})
			.withBook("Erster", {
				contributors: by,
				series: "Die Götter",
				seriesIndex: 1,
				reading: { status: "completed" },
			})
			.withBook("Vierter", {
				contributors: by,
				series: "Die Götter",
				seriesIndex: 4,
			})
			.withBook("Alleine", {
				contributors: [{ name: "Grimm, Liza", role: "author" }],
			})
			.withBook("Fremdes", {
				contributors: [{ name: "Jane Austen", role: "author" }],
			});
	});
	afterEach(() => vi.unstubAllGlobals());

	it("shows an author's books by series, under every spelling", async () => {
		renderApp("/authors/grimm%20liza");
		expect(
			await screen.findByRole("heading", { level: 1, name: "Liza Grimm" }),
		).toBeInTheDocument();
		expect(screen.getByText("4 books")).toBeInTheDocument();
		expect(screen.getByText("Also written Grimm, Liza")).toBeInTheDocument();
		const titles = await screen.findAllByRole("link", {
			name: /^(Erster|Zweiter|Vierter|Alleine|Fremdes)$/,
		});
		expect(titles.map((l) => l.lastElementChild?.textContent)).toEqual([
			"Erster",
			"Zweiter",
			"Vierter",
			"Alleine",
		]);
		expect(screen.getByRole("button", { name: "Liza Grimm" })).toHaveAttribute(
			"aria-pressed",
			"false",
		);
	});

	it("says so of an author nobody is", async () => {
		renderApp("/authors/nobody");
		expect(
			await screen.findByText("There is no such author among your books."),
		).toBeInTheDocument();
	});

	it("shows a series in its order, with what is read, next and missing", async () => {
		server.withListed("Die Götter", { title: "Fünfter", seriesIndex: 5 });
		const person = userEvent.setup();
		renderApp("/series/die%20gotter");
		expect(
			await screen.findByRole("heading", { level: 1, name: "Die Götter" }),
		).toBeInTheDocument();
		expect(screen.getByText("You have read 2 of 3.")).toBeInTheDocument();
		expect(
			screen.getByRole("link", { name: "4. Vierter" }),
		).toBeInTheDocument();
		expect(screen.getByText("Book 3 is missing")).toBeInTheDocument();
		expect(screen.getByText("5. Fünfter")).toBeInTheDocument();

		await person.click(
			screen.getByRole("button", { name: "Add Fünfter to the wishlist" }),
		);
		expect(await screen.findByText("Wished for")).toBeInTheDocument();
		const wish = server.requests.find(
			(r) => r.method === "POST" && r.path === "/books/wishes",
		);
		expect(wish?.body).toMatchObject({
			library: server.libraries[0]?.id,
			title: "Fünfter",
			provider: "openlibrary",
			series: { name: "Die Götter", index: 5 },
		});
	});
});

describe("the lists of authors and series", () => {
	beforeEach(() => {
		vi.stubGlobal("EventSource", undefined);
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Emma", {
				contributors: [{ name: "Jane Austen", role: "author" }],
			})
			.withBook("Persuasion", {
				contributors: [{ name: "Jane Austen", role: "author" }],
				series: "Bath",
			})
			.withBook("Dusk", {
				contributors: [{ name: "Henrik Halden", role: "author" }],
			});
	});
	afterEach(() => vi.unstubAllGlobals());

	it("lists the authors A to Z with their books, and opens one", async () => {
		const person = userEvent.setup();
		renderApp("/");
		await person.click(await screen.findByRole("link", { name: "Authors" }));
		const a = await screen.findByRole("region", { name: "A" });
		expect(a).toHaveTextContent("Jane Austen2 books");
		expect(screen.getByRole("region", { name: "H" })).toHaveTextContent(
			"Henrik Halden1 book",
		);
		await person.click(within(a).getByRole("link", { name: "Jane Austen" }));
		expect(
			await screen.findByRole("heading", { level: 1, name: "Jane Austen" }),
		).toBeInTheDocument();
	});

	it("lists the series", async () => {
		const person = userEvent.setup();
		renderApp("/");
		await person.click(await screen.findByRole("link", { name: "Series" }));
		await person.click(await screen.findByRole("link", { name: "Bath" }));
		expect(
			await screen.findByRole("heading", { level: 1, name: "Bath" }),
		).toBeInTheDocument();
	});
});

describe("links to authors and series", () => {
	beforeEach(() => {
		vi.stubGlobal("EventSource", undefined);
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Eislotus", {
				contributors: [{ name: "Grimm, Liza", role: "author" }],
				series: "Die Götter",
				seriesIndex: 1,
			});
	});
	afterEach(() => vi.unstubAllGlobals());

	it("goes from a book's page to its author and its series", async () => {
		const person = userEvent.setup();
		const { router } = renderApp("/books/book-1");
		expect(await screen.findByText(/^by/)).toHaveTextContent("by Grimm, Liza");
		await person.click(screen.getByRole("link", { name: "Grimm, Liza" }));
		await screen.findByRole("heading", { level: 1, name: "Grimm, Liza" });
		expect(decodeURI(router.state.location.pathname)).toBe(
			"/authors/grimm liza",
		);

		await person.click(await screen.findByRole("link", { name: "Die Götter" }));
		await screen.findByRole("heading", { level: 1, name: "Die Götter" });
		expect(decodeURI(router.state.location.pathname)).toBe(
			"/series/die gotter",
		);
	});

	it("offers authors and series in the quick search before the books", async () => {
		const person = userEvent.setup();
		const { router } = renderApp("/");
		await person.type(
			await screen.findByRole("combobox", { name: "Search books" }),
			"grimm",
		);
		const option = await screen.findByRole("option", {
			name: /Grimm, Liza\s*Author · 1 book/,
		});
		await person.click(option);
		await screen.findByRole("heading", { level: 1, name: "Grimm, Liza" });
		expect(decodeURI(router.state.location.pathname)).toBe(
			"/authors/grimm liza",
		);

		const box = screen.getByRole("combobox", { name: "Search books" });
		await person.type(box, "gotter");
		await screen.findByRole("option", { name: /Die Götter/ });
		await person.keyboard("{ArrowDown}{Enter}");
		await screen.findByRole("heading", { level: 1, name: "Die Götter" });
	});
});

describe("reviewing suggested genres", () => {
	const book = (id: string, title: string) => ({
		id,
		libraryId: "lib-1",
		title,
		authors: ["Lena Brandt"],
		authorKeys: ["donna leon"],
		formats: ["epub"],
		addedAt: "2026-01-01T00:00:00Z",
		status: "unread" as const,
		placeholder: false,
		filesMissing: false,
		ereaderFindings: [],
	});
	beforeEach(() => {
		vi.stubGlobal("EventSource", undefined);
		server
			.withAccount("Rita", "a long password", "editor")
			.signedInAs("Rita")
			.withLibrary("Novels");
		server.genreSuggestions = [
			{
				book: book("book-1", "Death at La Stella"),
				genre: "crime",
				method: "ensemble",
				score: 0.87,
				reasons: {
					words: ["kommissar", "mord"],
					inputs: [
						{ input: "words", score: 0.9 },
						{ input: "neighbours", score: 0.6 },
					],
				},
			},
			{
				book: book("book-2", "Marea Alta"),
				genre: "crime",
				method: "neighbours",
				score: 0.8,
			},
			{
				book: book("book-2", "Marea Alta"),
				genre: "travel",
				method: "vector",
				score: 0.06,
			},
		];
	});
	afterEach(() => vi.unstubAllGlobals());

	it("accepts and rejects suggestions, one genre at a time", async () => {
		const person = userEvent.setup();
		const { router } = renderApp("/");
		await person.click(await screen.findByRole("link", { name: "Genres" }));
		expect(
			await screen.findByRole("button", { name: "All: 3" }),
		).toHaveAttribute("aria-pressed", "true");
		await person.click(
			screen.getByRole("button", { name: "Crime & mystery: 2" }),
		);
		expect(router.state.location.search).toEqual({ genre: "crime" });
		await waitFor(() =>
			expect(screen.queryByText("Travel")).not.toBeInTheDocument(),
		);
		expect(
			screen.getByRole("button", { name: "Death at La Stella" }),
		).toBeInTheDocument();
		expect(screen.getByText("from the books most like it")).toBeInTheDocument();
		expect(screen.getByText("87% sure")).toBeInTheDocument();
		expect(
			screen.getByText("From its words 90% · the books most like it 60%"),
		).toBeInTheDocument();
		expect(screen.getByText("Its words: kommissar, mord")).toBeInTheDocument();

		await person.click(
			screen.getAllByRole("button", {
				name: "Accept Crime & mystery",
			})[0] as HTMLElement,
		);
		await waitFor(() =>
			expect(
				server.requests.find((r) => r.path === "/books/book-1/genres/crime")
					?.body,
			).toEqual({
				state: "accepted",
			}),
		);
		await person.click(await screen.findByRole("button", { name: "Reject" }));
		await waitFor(() =>
			expect(
				server.requests.find((r) => r.path === "/books/book-2/genres/crime")
					?.body,
			).toEqual({
				state: "rejected",
			}),
		);
		await person.click(await screen.findByRole("button", { name: "All: 1" }));
		expect(
			await screen.findByRole("button", { name: "Accept Travel" }),
		).toBeInTheDocument();
	});

	it("shows a suggestion's description in its row and the book beside the list", async () => {
		const person = userEvent.setup();
		server.withBook("Death at La Stella", {
			description: "Commissario Falconi investigates a death at the opera.",
			tags: ["Krimi"],
		});
		const { router } = renderApp("/genres");
		expect(
			await screen.findByText(/Falconi investigates a death/),
		).toBeInTheDocument();
		await person.click(
			screen.getByRole("button", { name: "Death at La Stella" }),
		);
		const panel = await screen.findByRole("dialog", {
			name: "Death at La Stella",
		});
		expect(router.state.location.search).toEqual({ book: "book-1" });
		await person.click(
			within(panel).getByRole("button", { name: "Accept Crime & mystery" }),
		);
		await waitFor(() =>
			expect(
				server.requests.find((r) => r.path === "/books/book-1/genres/crime")
					?.body,
			).toEqual({ state: "accepted" }),
		);
	});

	it("names the genres in German", async () => {
		setLocale("de");
		renderApp("/genres");
		expect(
			await screen.findByRole("button", { name: "Krimi: 2" }),
		).toBeInTheDocument();
		expect(
			screen.getByRole("button", { name: "Reisen: 1" }),
		).toBeInTheDocument();
	});
});

describe("cleaning up how books are described", () => {
	beforeEach(() => {
		vi.stubGlobal("EventSource", undefined);
		server
			.withAccount("Rita", "a long password", "editor")
			.signedInAs("Rita")
			.withLibrary("Novels");
		server.cleanup = [
			{
				kind: "authors",
				subject: "ulrike weidner",
				found: [
					{ name: "Weidner, Ulrike", books: 2 },
					{ name: "Ulrike Weidner", books: 1 },
				],
				fix: "merge",
				suggested: "Weidner, Ulrike",
				books: 3,
			},
			{
				kind: "titles",
				subject: "book-9",
				found: [
					{
						name: "Das stille Archiv: Historischer Roman (German Edition)",
						books: 1,
					},
				],
				fix: "retitle",
				suggested: "Das stille Archiv",
				books: 1,
				book: "book-9",
			},
			{
				kind: "placeholders",
				subject: "authors sort",
				found: [{ name: "authors_sort", books: 177 }],
				fix: "removeAuthor",
				books: 177,
			},
			{
				kind: "placeholders",
				subject: "unknown",
				found: [{ name: "Unknown", books: 3 }],
				fix: "removeAuthor",
				books: 3,
			},
		];
	});
	afterEach(() => vi.unstubAllGlobals());

	it("merges an author's spellings into the one chosen, and leaves a title as it is", async () => {
		const person = userEvent.setup();
		const { router } = renderApp("/");
		await person.click(await screen.findByRole("link", { name: "Clean up" }));
		expect(
			await screen.findByRole("button", { name: "Author spellings: 1" }),
		).toHaveAttribute("aria-pressed", "true");
		expect(
			screen.getByRole("button", { name: "Placeholder authors: 2" }),
		).toBeInTheDocument();
		expect(
			screen.getByRole("radio", { name: /^Weidner, Ulrike Books: 2/ }),
		).toBeChecked();

		await person.click(
			screen.getByRole("radio", { name: /^Ulrike Weidner Books: 1/ }),
		);
		await person.click(
			screen.getByRole("button", { name: "Use this spelling" }),
		);
		expect(await screen.findByRole("status")).toHaveTextContent(
			"Being applied to 3 books.",
		);
		expect(
			screen.getByRole("link", { name: "See how it goes" }),
		).toHaveAttribute("href", "/bulk/bulk-1");
		expect(
			server.requests.find((r) => r.path === "/cleanup/apply")?.body,
		).toEqual({
			kind: "authors",
			picks: [{ subject: "ulrike weidner", to: "Ulrike Weidner" }],
		});
		expect(
			await screen.findByText("Nothing to suggest here."),
		).toBeInTheDocument();

		await person.click(
			screen.getByRole("button", { name: "Title additions: 1" }),
		);
		expect(router.state.location.search).toEqual({ kind: "titles" });
		expect(
			await screen.findByText("Das stille Archiv"),
		).toBeInTheDocument();
		expect(
			screen.getByRole("button", {
				name: "Das stille Archiv: Historischer Roman (German Edition)",
			}),
		).toBeInTheDocument();
		await person.click(screen.getByRole("button", { name: "Leave it" }));
		expect(
			await screen.findByText("Nothing to suggest here."),
		).toBeInTheDocument();
		expect(
			server.requests.find((r) => r.path === "/cleanup/dismiss")?.body,
		).toEqual({
			kind: "titles",
			subject: "book-9",
		});
	});

	it("brings a suggestion back with the error when the server refuses it", async () => {
		const person = userEvent.setup();
		renderApp("/cleanup?kind=titles");
		await screen.findByText("Das stille Archiv");
		server.cleanup = server.cleanup.filter((s) => s.kind !== "titles");
		await person.click(screen.getByRole("button", { name: "Leave it" }));
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"There is no such suggestion",
		);
		expect(screen.getByText("Das stille Archiv")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Leave it" })).toBeEnabled();
	});

	it("shows each book of a suggestion before and after, with what providers say", async () => {
		const person = userEvent.setup();
		const book = (n: number) => ({
			id: `book-${n}`,
			title: `Weidner book ${n}`,
			fields: [
				{
					name: "contributors" as const,
					before: "Ulrike Weidner",
					after: "Weidner, Ulrike",
				},
				{
					name: "title" as const,
					before: "Locked title",
					after: "Other title",
					locked: true,
				},
			],
			evidence:
				n === 1
					? [
							{
								provider: "hardcover",
								source: "match" as const,
								field: "authors" as const,
								value: "Weidner, Ulrike",
								verdict: "agrees" as const,
							},
							{
								provider: "openlibrary",
								source: "cached" as const,
								field: "authors" as const,
								value: "U. Weidner",
								verdict: "differs" as const,
							},
						]
					: [],
		});
		server.cleanupPreviews["authors:ulrike weidner"] = [
			1, 2, 3, 4, 5, 6, 7,
		].map(book);
		renderApp("/cleanup");
		await screen.findByText("Spelling to keep");
		expect(
			server.requests.some((r) => r.path === "/cleanup/preview"),
		).toBe(false);
		const item = screen
			.getAllByRole("listitem")
			.find((li) => within(li).queryByText("Spelling to keep"));
		if (!item) throw new Error("no suggestion");
		await person.click(
			within(item).getByRole("button", { name: "Show the books" }),
		);
		expect(
			await within(item).findByRole("button", { name: "Weidner book 5" }),
		).toBeVisible();
		expect(
			within(item).queryByRole("button", { name: "Weidner book 6" }),
		).toBeNull();
		expect(
			within(item).getAllByText("Ulrike Weidner", { selector: "del" }),
		).toHaveLength(5);
		expect(
			within(item).getAllByText("Weidner, Ulrike", { selector: "ins" }),
		).toHaveLength(5);
		expect(within(item).getAllByText("Locked title")).toHaveLength(5);
		expect(
			within(item).getAllByText(/Locked, stays as it is/),
		).toHaveLength(5);
		expect(within(item).getByText(/agrees/)).toBeInTheDocument();
		expect(within(item).getByText(/differs/)).toBeInTheDocument();
		expect(within(item).getByText("Hardcover says:")).toBeInTheDocument();
		await person.click(
			within(item).getByRole("button", { name: "and 2 more" }),
		);
		expect(
			await within(item).findByRole("button", { name: "Weidner book 7" }),
		).toBeVisible();
	});

	it("asks which the name of a clash is, ticks nothing that takes data away and applies the choice", async () => {
		const person = userEvent.setup();
		const clash = (suggested?: "nameIsSeries") => ({
			kind: "clashes" as const,
			subject: "kommissar falkner",
			found: [{ name: "Kommissar Falkner", books: 40 }],
			fix: "choose" as const,
			...(suggested ? { suggested } : {}),
			books: 30,
		});
		server.cleanup.push(clash());
		server.cleanupPreviews["clashes:kommissar falkner:nameIsSeries"] = [
			{
				id: "book-1",
				title: "Kommissar Falkner 2931: Fall 31",
				fields: [
					{ name: "series", before: "", after: "Kommissar Falkner #2931" },
				],
				evidence: [],
			},
		];
		server.cleanupPreviews["clashes:kommissar falkner:clearSeries"] = [
			{
				id: "book-2",
				title: "Kommissar Falkner 2900: Fall 0",
				fields: [
					{ name: "series", before: "Kommissar Falkner #2900", after: "" },
				],
				evidence: [],
			},
		];
		renderApp("/cleanup?kind=clashes");
		await screen.findByText(/is both an author and a series here/);
		const radios = screen.getAllByRole("radio");
		expect(radios).toHaveLength(2);
		expect(radios.some((r) => (r as HTMLInputElement).checked)).toBe(false);
		const apply = screen.getByRole("button", { name: "Choose which it is" });
		expect(apply).toBeDisabled();

		const [first, second] = screen.getAllByRole("button", {
			name: "Show the books",
		});
		await person.click(second as HTMLElement);
		expect(
			await screen.findByRole("button", { name: "Kommissar Falkner 2900: Fall 0" }),
		).toBeVisible();
		expect(screen.getByText("Kommissar Falkner #2900")).toBeInTheDocument();
		await person.click(first as HTMLElement);
		expect(
			await screen.findByText("Kommissar Falkner #2931"),
		).toBeInTheDocument();

		await person.click(radios[0] as HTMLElement);
		await person.click(screen.getByRole("button", { name: "Make it the series" }));
		await waitFor(() =>
			expect(
				server.requests.find((r) => r.path === "/cleanup/apply")?.body,
			).toEqual({
				kind: "clashes",
				picks: [{ subject: "kommissar falkner", fix: "nameIsSeries" }],
			}),
		);
	});

	it("ticks the fix the titles and the providers point to, and nothing else", async () => {
		server.cleanup.push({
			kind: "clashes",
			subject: "kommissar falkner",
			found: [{ name: "Kommissar Falkner", books: 40 }],
			fix: "choose",
			suggested: "nameIsSeries",
			books: 30,
		});
		renderApp("/cleanup?kind=clashes");
		await screen.findByText(/is both an author and a series here/);
		const [series, author] = screen.getAllByRole("radio") as HTMLInputElement[];
		expect(series?.checked).toBe(true);
		expect(author?.checked).toBe(false);
		expect(screen.getByText(/suggested by the titles/)).toBeInTheDocument();
	});

	it("keeps a spelling typed in, of the same name", async () => {
		const person = userEvent.setup();
		renderApp("/cleanup");
		await person.type(
			await screen.findByRole("textbox", { name: "Another spelling" }),
			"Ulrike A. Weidner",
		);
		expect(
			screen.getByRole("radio", { name: /^Another spelling:/ }),
		).toBeChecked();
		await person.click(
			screen.getByRole("button", { name: "Use this spelling" }),
		);
		await waitFor(() =>
			expect(
				server.requests.find((r) => r.path === "/cleanup/apply")?.body,
			).toEqual({
				kind: "authors",
				picks: [{ subject: "ulrike weidner", to: "Ulrike A. Weidner" }],
			}),
		);
	});

	it("applies every suggestion of a kind once asked twice, and shows how it goes", async () => {
		const person = userEvent.setup();
		const { router } = renderApp("/cleanup?kind=placeholders");
		expect(
			await screen.findByText("“authors_sort” is not a name."),
		).toBeInTheDocument();
		await person.click(screen.getByRole("button", { name: "Apply all 2" }));
		expect(server.requests.some((r) => r.path === "/cleanup/apply")).toBe(
			false,
		);
		await person.click(screen.getByRole("button", { name: "Apply all" }));
		expect(
			await screen.findByRole("heading", { name: "Editing many books" }),
		).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/bulk/bulk-1");
		expect(
			server.requests.find((r) => r.path === "/cleanup/apply")?.body,
		).toEqual({ kind: "placeholders" });
	});

	it("puts the books whose titles name a series into it", async () => {
		server.cleanup.push({
			kind: "series",
			subject: "sternwanderer",
			found: [
				{
					name: "Sternwanderer 01 - Leuchtturmwärter",
					books: 1,
					book: "book-1",
					position: 1,
					title: "Leuchtturmwärter",
				},
				{
					name: "Wellenbrecher (Sternwanderer #2.5)",
					books: 1,
					book: "book-2",
					position: 2.5,
					title: "Wellenbrecher",
				},
			],
			fix: "setSeries",
			suggested: "Sternwanderer",
			books: 2,
		});
		const person = userEvent.setup();
		const { router } = renderApp("/cleanup?kind=series");
		expect(
			await screen.findByText("Series “Sternwanderer”"),
		).toBeInTheDocument();
		expect(
			screen.getByRole("button", { name: "Series in titles: 1" }),
		).toHaveAttribute("aria-pressed", "true");
		expect(
			screen.getByRole("button", {
				name: "Sternwanderer 01 - Leuchtturmwärter",
			}),
		).toBeInTheDocument();
		await person.click(
			screen.getByRole("button", { name: "Sternwanderer 01 - Leuchtturmwärter" }),
		);
		expect(router.state.location.search).toEqual({ kind: "series", book: "book-1" });
		expect(screen.getByText("1: Leuchtturmwärter")).toBeInTheDocument();
		expect(screen.getByText("2.5: Wellenbrecher")).toBeInTheDocument();
		await person.click(
			screen.getByRole("button", { name: "Put them into the series" }),
		);
		expect(await screen.findByRole("status")).toHaveTextContent(
			"Being applied to 2 books.",
		);
		expect(
			server.requests.find((r) => r.path === "/cleanup/apply")?.body,
		).toEqual({
			kind: "series",
			picks: [{ subject: "sternwanderer" }],
		});
	});

	it("is not offered to a reader", async () => {
		server.withAccount("Rob", "a long password", "reader").signedInAs("Rob");
		const { router } = renderApp("/cleanup");
		expect(
			await screen.findByRole("link", { name: "Library" }),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("link", { name: "Clean up" }),
		).not.toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/");
	});
});

describe("searching by a description", () => {
	beforeEach(() => {
		vi.stubGlobal("EventSource", undefined);
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Death at La Stella", {
				description:
					"Commissario Falconi, a detective in Venice, investigates a death.",
			})
			.withBook("Falconi's Cookbook", {
				description: "Recipes from the detective's Venice.",
			})
			.withBook("A Gardening Year", { description: "What to sow when." });
	});
	afterEach(() => vi.unstubAllGlobals());

	it("lists the books nearest what is described, and keeps it in the address", async () => {
		const person = userEvent.setup();
		const { router } = renderApp("/search");
		await person.click(
			await screen.findByRole("button", { name: "Description" }),
		);
		expect(screen.getByRole("button", { name: "Description" })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		expect(
			screen.queryByRole("complementary", { name: "Filters" }),
		).not.toBeInTheDocument();
		await person.type(
			screen.getByRole("searchbox", { name: "What the books are about" }),
			"a detective in Venice",
		);
		await person.keyboard("{Enter}");

		const found = within(
			await screen.findByRole("region", { name: "Books found" }),
		);
		const links = await found.findAllByRole("link", {
			name: /Stella|Cookbook/,
		});
		expect(links.map((l) => l.textContent)).toEqual([
			"Death at La Stella",
			"Falconi's Cookbook",
		]);
		expect(
			found.queryByRole("link", { name: "A Gardening Year" }),
		).not.toBeInTheDocument();
		expect(router.state.location.search).toMatchObject({
			mode: "description",
			q: "a detective in Venice",
		});
		expect(
			server.requests.some((r) => r.path.startsWith("/search/similar?")),
		).toBe(true);
	});

	it("says so while the model cannot run", async () => {
		server.describable = false;
		renderApp("/search?mode=description&q=Venice");
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Searching by description needs the embedding model, which cannot run here yet.",
		);
	});
});

describe("sending to an e-reader", () => {
	const epub = {
		id: "file-1",
		kind: "ebook" as const,
		format: "epub",
		name: "Persuasion.epub",
		size: 1_400_000,
		missing: false,
		drm: false,
		extractState: "done" as const,
	};

	it("sends a book from its page, says it waits, and takes it back", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withBook("Persuasion", { files: [epub] });
		server.devices = [
			{ id: "d-1", name: "Tolino", createdAt: "2026-01-04T08:00:00Z" },
		];
		renderApp("/books/book-1");
		const section = within(
			await screen.findByRole("region", { name: "E-readers" }),
		);
		await person.selectOptions(
			await section.findByRole("combobox", { name: "Send to an e-reader" }),
			"Tolino",
		);
		expect(await section.findByText("Waiting for Tolino")).toBeInTheDocument();
		expect(server.deliveries).toHaveLength(1);

		await person.click(section.getByRole("button", { name: "Take back" }));
		await waitFor(() =>
			expect(section.queryByText("Waiting for Tolino")).not.toBeInTheDocument(),
		);
		expect(server.deliveries).toHaveLength(0);
	});

	it("lists a device's books from the profile, and takes a waiting one off", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withBook("Persuasion", { files: [epub] })
			.withBook("Emma", {
				files: [{ ...epub, id: "file-2", name: "Emma.epub" }],
			})
			.withBook("Sanditon", {
				files: [{ ...epub, id: "file-3", name: "Sanditon.epub" }],
			});
		server.devices = [
			{ id: "d-1", name: "Kobo", createdAt: "2026-01-04T08:00:00Z" },
		];
		server.deliveries = [
			{
				id: "dl-1",
				bookId: "book-1",
				deviceId: "d-1",
				deviceName: "Kobo",
				queuedAt: "2026-01-05T08:00:00Z",
				deliveredAt: "2026-01-06T08:00:00Z",
				sentFixed: true,
			},
			{
				id: "dl-2",
				bookId: "book-2",
				deviceId: "d-1",
				deviceName: "Kobo",
				queuedAt: "2026-01-07T08:00:00Z",
				syncedAt: "2026-01-07T09:00:00Z",
			},
			{
				id: "dl-3",
				bookId: "book-3",
				deviceId: "d-1",
				deviceName: "Kobo",
				queuedAt: "2026-01-08T08:00:00Z",
			},
		];
		renderApp("/profile");
		await person.click(
			await screen.findByRole("link", { name: "Books on Kobo" }),
		);
		expect(
			await screen.findByRole("heading", { name: "Kobo" }),
		).toBeInTheDocument();
		const list = within(
			await screen.findByRole("list", { name: "Books on this e-reader" }),
		);
		expect(
			list.getAllByRole("listitem").map((li) => li.getAttribute("aria-label")),
		).toEqual(["Sanditon", "Emma", "Persuasion"]);
		const persuasion = within(
			list.getByRole("listitem", { name: "Persuasion" }),
		);
		expect(
			persuasion.getByText(/^On the e-reader since .*, sent fixed$/),
		).toBeInTheDocument();
		expect(persuasion.queryByRole("button")).not.toBeInTheDocument();
		const kepub = screen.getByRole("checkbox", {
			name: "Send KEPUBs to this Kobo reader",
		});
		expect(kepub).not.toBeChecked();
		await person.click(kepub);
		await waitFor(() => expect(kepub).toBeChecked());
		expect(server.devices[0]?.kepub).toBe(true);
		expect(
			within(list.getByRole("listitem", { name: "Emma" })).getByText(
				/^Announced to the reader/,
			),
		).toBeInTheDocument();

		await person.click(
			list.getByRole("button", { name: "Take Sanditon off this device" }),
		);
		await waitFor(() =>
			expect(
				list.queryByRole("listitem", { name: "Sanditon" }),
			).not.toBeInTheDocument(),
		);
		expect(server.deliveries.map((d) => d.id)).toEqual(["dl-1", "dl-2"]);
	});

	it("keeps a device stocked from the shelves it follows and says where a book came from", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withBook("Persuasion", { files: [epub] });
		server.devices = [
			{ id: "d-1", name: "Kobo", createdAt: "2026-01-04T08:00:00Z" },
		];
		server.collections = [
			{
				id: "col-1",
				name: "Holiday",
				description: "",
				visibility: "private",
				ownerId: "u-1",
				ownerName: "Rita",
				mine: true,
				updatedAt: "2026-01-01T08:00:00Z",
				books: ["book-1"],
			},
		];
		server.deliveries = [
			{
				id: "dl-1",
				bookId: "book-1",
				deviceId: "d-1",
				deviceName: "Kobo",
				queuedAt: "2026-01-05T08:00:00Z",
				origins: [{ kind: "collection", name: "Holiday" }],
			},
		];
		renderApp("/devices/d-1");
		const list = within(
			await screen.findByRole("list", { name: "Books on this e-reader" }),
		);
		expect(list.getByText("From Holiday")).toBeInTheDocument();
		const holiday = await screen.findByRole("checkbox", { name: "Holiday" });
		expect(holiday).not.toBeChecked();
		await person.click(holiday);
		await waitFor(() => expect(holiday).toBeChecked());
		await person.click(screen.getByRole("checkbox", { name: "Reading" }));
		await waitFor(() =>
			expect(server.deviceSources["d-1"]).toEqual([
				{ kind: "collection", shelf: "col-1" },
				{ kind: "reading" },
			]),
		);
		await person.click(holiday);
		await waitFor(() =>
			expect(server.deviceSources["d-1"]).toEqual([{ kind: "reading" }]),
		);
	});

	it("says a device that is not one's own is not there", async () => {
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita");
		renderApp("/devices/d-9");
		expect(
			await screen.findByText("There is no such e-reader among yours."),
		).toBeInTheDocument();
	});

	it("says where to add an e-reader when there is none", async () => {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withBook("Persuasion", { files: [epub] });
		renderApp("/books/book-1");
		const section = within(
			await screen.findByRole("region", { name: "E-readers" }),
		);
		expect(
			await section.findByRole("link", { name: "Add one on your profile." }),
		).toHaveAttribute("href", "/profile");
	});
});

describe("sending to a Kindle", () => {
	const epub = {
		id: "file-1",
		kind: "ebook" as const,
		format: "epub",
		name: "Persuasion.epub",
		size: 1_400_000,
		missing: false,
		drm: false,
		extractState: "done" as const,
	};

	it("offers nothing on a book's page while no mail server is set up", async () => {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withBook("Persuasion", { files: [epub] });
		renderApp("/books/book-1");
		await screen.findByRole("region", { name: "E-readers" });
		expect(screen.queryByRole("region", { name: "Kindle" })).not.toBeInTheDocument();
	});

	it("keeps the address from the profile, and refuses one that is not a Kindle's", async () => {
		const person = userEvent.setup();
		server.kindle.available = true;
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita");
		renderApp("/profile");
		const field = await screen.findByLabelText(/Kindle e-mail address/);
		await person.type(field, "rita@example.org");
		await person.click(screen.getByRole("button", { name: "Save address" }));
		expect(
			await screen.findByText(/Give the address of your Kindle/),
		).toBeInTheDocument();
		expect(server.kindle.address).toBe("");

		await person.clear(field);
		await person.type(field, "rita_1@kindle.com");
		await person.click(screen.getByRole("button", { name: "Save address" }));
		await waitFor(() => expect(server.kindle.address).toBe("rita_1@kindle.com"));
	});

	it("sends a book from its page and says where the approved sender is needed", async () => {
		const person = userEvent.setup();
		server.kindle.available = true;
		server.kindle.address = "rita_1@kindle.com";
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withBook("Persuasion", { files: [epub] });
		renderApp("/books/book-1");
		const section = within(await screen.findByRole("region", { name: "Kindle" }));
		expect(section.getByText(/library@example\.org/)).toBeInTheDocument();
		await person.click(section.getByRole("button", { name: "Send to Kindle" }));
		expect(
			await section.findByText("On its way to rita_1@kindle.com"),
		).toBeInTheDocument();
		expect(server.kindleSends).toHaveLength(1);

		await person.click(section.getByRole("button", { name: "Send to Kindle" }));
		expect(await section.findByText("It is already on its way.")).toBeInTheDocument();
		expect(server.kindleSends).toHaveLength(1);
	});

	it("asks for an address first", async () => {
		server.kindle.available = true;
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withBook("Persuasion", { files: [epub] });
		renderApp("/books/book-1");
		const section = within(await screen.findByRole("region", { name: "Kindle" }));
		expect(section.queryByRole("button", { name: "Send to Kindle" })).not.toBeInTheDocument();
		expect(section.getByRole("link", { name: "Add it on your profile." })).toBeInTheDocument();
	});
});

describe("the overview", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("shows an editor how far the work is and what the library holds", async () => {
		vi.stubGlobal("EventSource", undefined);
		server
			.withAccount("Eddie", "a long password", "editor")
			.signedInAs("Eddie");
		renderApp("/");
		const person = userEvent.setup();
		await person.click(await screen.findByRole("link", { name: "Overview" }));
		const work = within(
			await screen.findByRole("region", { name: "Background work" }),
		);
		expect(await work.findByText("1,300 of 1,500")).toBeInTheDocument();
		expect(
			work.getByText("400 in the last hour · about 30 min left"),
		).toBeInTheDocument();
		expect(
			work.getByRole("link", { name: "4 could not be read: see the jobs" }),
		).toHaveAttribute("href", "/jobs");
		expect(
			work.getByText(
				"60 in the last hour · about 30 min left · 2 possible duplicates to decide",
			),
		).toBeInTheDocument();

		const library = within(
			screen.getByRole("region", { name: "What the library holds" }),
		);
		expect(library.getByText("Books").nextSibling).toHaveTextContent("1,200");
		expect(library.getByText("Size").nextSibling).toHaveTextContent("3.4 GB");
		const formats = within(
			library.getByRole("region", { name: "Files by format" }),
		);
		expect(formats.getByText("EPUB")).toBeInTheDocument();
		const languages = within(
			library.getByRole("region", { name: "Books by language" }),
		);
		expect(languages.getByText("Not known")).toBeInTheDocument();
		expect(library.queryByText(/files missing/)).not.toBeInTheDocument();
	});

	it("tells an administrator that the machine has room", async () => {
		vi.stubGlobal("EventSource", undefined);
		server.withAccount("Ada", "a long password", "admin").signedInAs("Ada");
		renderApp("/overview");
		const panel = within(
			await screen.findByRole("region", { name: "This machine" }),
		);
		expect(
			await panel.findByText(
				"There is room for Postgres, the app and the embedding model, and space on the disk.",
			),
		).toBeInTheDocument();
		expect(
			panel.getByText("Free on the data directory's disk").nextSibling,
		).toHaveTextContent("80 GB of 110 GB");
		expect(
			panel.getByText("Embedding model on the CPU").nextSibling,
		).toHaveTextContent("734 MB (intfloat/multilingual-e5-small)");
	});

	it("lists how each part of GOtome is doing, with a word for each status", async () => {
		vi.stubGlobal("EventSource", undefined);
		server.withAccount("Ada", "a long password", "admin").signedInAs("Ada");
		renderApp("/overview");
		const panel = within(
			await screen.findByRole("region", { name: "This machine" }),
		);
		const heading = await panel.findByRole("heading", {
			name: "Parts of GOtome",
		});
		const items = within(heading.parentElement as HTMLElement).getAllByRole(
			"listitem",
		);
		expect(items[0]).toHaveTextContent("Database · Fine · 1.5 ms");
		expect(items[2]).toHaveTextContent("Search index backlog · Degraded · 900 s");
		expect(items[2]).toHaveTextContent(
			"12 changes wait for the search index",
		);
		expect(items[3]).toHaveTextContent("Metadata source openlibrary · Fine");
	});

	it("warns an administrator of settings too large for the machine, with the commands that fit", async () => {
		vi.stubGlobal("EventSource", undefined);
		server.withAccount("Ada", "a long password", "admin").signedInAs("Ada");
		server.health = {
			...server.health,
			memory: {
				...server.health.memory,
				needBytes: 11_000_000_000,
				budgetBytes: 4_300_000_000,
			},
			disk: {
				...server.health.disk,
				freeBytes: 2_000_000_000,
				needFreeBytes: 11_000_000_000,
			},
			warnings: [
				{
					kind: "memory",
					commands: ["ALTER SYSTEM SET shared_buffers = '1024MB';"],
				},
				{ kind: "disk", commands: [] },
				{ kind: "watches", commands: [] },
			],
		};
		renderApp("/overview");
		const panel = within(
			await screen.findByRole("region", { name: "This machine" }),
		);
		expect(
			await panel.findByText(/may take 11 GB, more than the 4.3 GB/),
		).toBeInTheDocument();
		expect(
			panel.getByText(
				/docker compose exec db psql -U gotome -d gotome -c "ALTER SYSTEM SET shared_buffers = '1024MB';"/,
			),
		).toHaveTextContent(/docker compose restart db$/);
		expect(
			panel.getByText(
				/Only 2 GB is free on the data directory's disk; keep at least 11 GB\./,
			),
		).toHaveTextContent(/docker image prune/);
		expect(
			panel.getByText(/allows 65,536 inotify watches and 120 are taken/),
		).toHaveTextContent(/fs\.inotify\.max_user_watches=524288/);
		expect(panel.queryByText(/There is room/)).not.toBeInTheDocument();
	});

	it("does not show an editor the machine", async () => {
		vi.stubGlobal("EventSource", undefined);
		server
			.withAccount("Eddie", "a long password", "editor")
			.signedInAs("Eddie");
		renderApp("/overview");
		expect(
			await screen.findByRole("region", { name: "Background work" }),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("region", { name: "This machine" }),
		).not.toBeInTheDocument();
		expect(server.requests.some((r) => r.path === "/system/health")).toBe(
			false,
		);
	});

	it("counts the books with files missing and leads to them", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels");
		server.figures.withMissingFiles = 1234;
		const { router } = renderApp("/overview");
		await person.click(
			await screen.findByRole("link", {
				name: "1,234 books have files missing from the library folder",
			}),
		);
		await waitFor(() => expect(router.state.location.pathname).toBe("/"));
		expect(router.state.location.search).toMatchObject({ files: ["missing"] });
	});

	it("counts the books slow on e-readers and leads to them", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels");
		server.figures.withEreaderFindings = 41;
		const { router } = renderApp("/overview");
		await person.click(
			await screen.findByRole("link", {
				name: "41 books have EPUBs that may be slow or troublesome on e-readers",
			}),
		);
		await waitFor(() => expect(router.state.location.pathname).toBe("/"));
		expect(router.state.location.search).toMatchObject({
			ereader: [
				"large-document",
				"large-fonts",
				"large-image",
				"missing-resources",
				"malformed-document",
				"broken-toc",
			],
		});
	});

	it("splits the e-reader findings by kind and says what the filtered list shows", async () => {
		const person = userEvent.setup();
		const file = (id: string, findings: ("large-image" | "broken-toc")[]) => ({
			id,
			kind: "ebook" as const,
			format: "epub",
			name: `${id}.epub`,
			size: 1000,
			missing: false,
			drm: false,
			extractState: "done" as const,
			ereader: {
				findings,
				largestDocument: 0,
				fonts: 0,
				fontBytes: 0,
				largestImage: 9_000_000,
				imageWidth: 0,
				imageHeight: 0,
				missingResources: [],
				malformedDocuments: [],
				brokenTocEntries: [],
			},
		});
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels", { mode: "external", writable: false })
			.withBook("Der Schwalbenturm", { files: [file("tower", ["large-image"])] })
			.withBook("Emma", { files: [file("emma", ["broken-toc"])] })
			.withBook("Persuasion");
		server.figures.withEreaderFindings = 2;
		server.figures.ereaderKinds = [
			{ name: "large-image", count: 1 },
			{ name: "broken-toc", count: 1 },
		];
		const { router } = renderApp("/overview");
		await person.click(
			await screen.findByRole("link", { name: "Very large images: 1" }),
		);
		await waitFor(() => expect(router.state.location.pathname).toBe("/"));
		expect(router.state.location.search).toMatchObject({ ereader: ["large-image"] });
		expect(
			await screen.findByText(
				"Showing books whose EPUBs may be slow or troublesome on e-readers: Very large images",
			),
		).toBeInTheDocument();
		expect(
			await screen.findByRole("img", {
				name: "May be slow or troublesome on e-readers: Very large images",
			}),
		).toBeInTheDocument();
		expect(screen.queryByText("Emma")).not.toBeInTheDocument();
		await person.click(screen.getByRole("button", { name: "Show all books" }));
		await waitFor(() =>
			expect(screen.queryByText(/^Showing books whose EPUBs/)).not.toBeInTheDocument(),
		);
		expect((await screen.findAllByRole("link", { name: "Persuasion" })).length).toBeGreaterThan(0);
	});

	it("says why Fix is missing in a library GOtome cannot write to", async () => {
		server
			.withAccount("Edith", "a long password", "editor")
			.signedInAs("Edith")
			.withLibrary("Shelf", { mode: "external", writable: false })
			.withBook("Der Schwalbenturm", {
				files: [
					{
						id: "tower",
						kind: "ebook" as const,
						format: "epub",
						name: "Schwalbenturm.epub",
						size: 1000,
						missing: false,
						drm: false,
						extractState: "done" as const,
						ereader: {
							findings: ["broken-toc" as const],
							largestDocument: 0,
							fonts: 0,
							fontBytes: 0,
							largestImage: 0,
							imageWidth: 0,
							imageHeight: 0,
							missingResources: [],
							malformedDocuments: [],
							brokenTocEntries: ["a"],
						},
					},
				],
			});
		renderApp("/books/book-1");
		const files = within(await screen.findByRole("region", { name: "Files" }));
		expect(
			await files.findByText(/the library's folder is read-only for GOtome/),
		).toBeInTheDocument();
		expect(files.queryByRole("button", { name: /Repair/ })).not.toBeInTheDocument();
	});

	it("shows a reader what the library holds and not the work", async () => {
		server.withAccount("Rita", "a long password", "reader").signedInAs("Rita");
		renderApp("/overview");
		expect(
			await screen.findByRole("region", { name: "What the library holds" }),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("region", { name: "Background work" }),
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole("region", { name: "This machine" }),
		).not.toBeInTheDocument();
	});
});

describe("pausing the embedding", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("shows how far the books are, and pauses and starts it again", async () => {
		vi.stubGlobal("EventSource", undefined);
		server.withAccount("Ada", "a long password", "admin").signedInAs("Ada");
		const person = userEvent.setup();
		renderApp("/jobs");
		const panel = within(
			await screen.findByRole("region", {
				name: "Working out what books are about",
			}),
		);
		expect(
			await panel.findByText(
				"Described: 80 of 120 books. Read: 60 of 100 books with text.",
			),
		).toBeInTheDocument();
		expect(
			panel.getByText("Running, with intfloat/multilingual-e5-small."),
		).toBeInTheDocument();

		await person.click(panel.getByRole("button", { name: "Pause" }));
		expect(
			await panel.findByRole("button", { name: "Start" }),
		).toBeInTheDocument();
		expect(panel.getByText(/^Paused\./)).toBeInTheDocument();
		expect(
			server.requests.find(
				(r) => r.method === "PATCH" && r.path === "/settings",
			)?.body,
		).toEqual({
			values: { "embedding.enabled": "off" },
		});

		await person.click(panel.getByRole("button", { name: "Start" }));
		expect(
			await panel.findByRole("button", { name: "Pause" }),
		).toBeInTheDocument();
		expect(server.embedding.enabled).toBe(true);
		expect(
			panel.getByRole("link", { name: "Choose the model" }),
		).toHaveAttribute("href", "/admin/settings#embedding-model");
	});

	it("shows how far the passages are while they are on", async () => {
		vi.stubGlobal("EventSource", undefined);
		server.embedding.passages = {
			withText: 100,
			withPassages: 40,
			bytes: 3_000_000,
		};
		server.withAccount("Ada", "a long password", "admin").signedInAs("Ada");
		renderApp("/jobs");
		const panel = within(
			await screen.findByRole("region", {
				name: "Working out what books are about",
			}),
		);
		expect(
			await panel.findByText(
				/^Passages: 40 of 100 books with text, 3 MB on disk\.$/,
			),
		).toBeInTheDocument();
	});

	it("shows an editor the progress without the button", async () => {
		vi.stubGlobal("EventSource", undefined);
		server
			.withAccount("Eddie", "a long password", "editor")
			.signedInAs("Eddie");
		renderApp("/jobs");
		const panel = within(
			await screen.findByRole("region", {
				name: "Working out what books are about",
			}),
		);
		expect(
			await panel.findByText(/^Described: 80 of 120 books/),
		).toBeInTheDocument();
		expect(
			panel.queryByRole("button", { name: "Pause" }),
		).not.toBeInTheDocument();
		expect(
			panel.queryByRole("link", { name: "Choose the model" }),
		).not.toBeInTheDocument();
	});
});

describe("applying clean-ups and reviewing matches by rule", () => {
	beforeEach(() => {
		vi.stubGlobal("EventSource", undefined);
		server
			.withAccount("Rita", "a long password", "editor")
			.signedInAs("Rita")
			.withLibrary("Novels");
	});
	afterEach(() => vi.unstubAllGlobals());

	it("counts what a kind would apply by itself, and does a dry run before the run it asks about", async () => {
		const person = userEvent.setup();
		server.cleanup = [
			{
				kind: "titles",
				subject: "book-9",
				found: [{ name: "Das stille Archiv (German Edition)", books: 1 }],
				fix: "retitle",
				suggested: "Das stille Archiv",
				books: 1,
				book: "book-9",
			},
		];
		server.autoCleanup = {
			kinds: [
				{ kind: "titles", suggestions: 12, books: 12 },
				{ kind: "authors", suggestions: 0, books: 0 },
			],
		};
		renderApp("/cleanup?kind=titles");
		const panel = await screen.findByRole("region", { name: "Apply by itself" });
		expect(panel).toHaveTextContent("12 suggestions on 12 books");

		await person.click(
			within(panel).getByRole("button", { name: "Dry run: title additions" }),
		);
		expect(await within(panel).findByRole("status")).toHaveTextContent(
			"The dry run is queued",
		);
		expect(
			within(panel).getByRole("link", { name: "See it under Changes" }),
		).toHaveAttribute("href", "/curation?run=run-1");
		expect(
			server.requests.find((r) => r.path === "/curation/cleanup" && r.method === "POST")?.body,
		).toEqual({ kinds: ["titles"], dryRun: true });

		await person.click(
			within(panel).getByRole("button", { name: "Run: title additions" }),
		);
		expect(panel).toHaveTextContent("Run it on 12?");
		await person.click(
			within(panel).getByRole("button", { name: "Yes, run it on 12" }),
		);
		await waitFor(() =>
			expect(
				server.requests.filter((r) => r.path === "/curation/cleanup" && r.method === "POST").at(-1)
					?.body,
			).toEqual({ kinds: ["titles"], dryRun: false }),
		);
	});

	it("offers nothing to run where the rule takes nothing, and no panel for clashes", async () => {
		const person = userEvent.setup();
		server.autoCleanup = { kinds: [{ kind: "authors", suggestions: 0, books: 0 }] };
		renderApp("/cleanup?kind=authors");
		const panel = await screen.findByRole("region", { name: "Apply by itself" });
		expect(
			within(panel).getByRole("button", { name: "Run: author spellings" }),
		).toBeDisabled();
		await person.click(screen.getByRole("button", { name: /^Authors that are series/ }));
		await waitFor(() =>
			expect(screen.queryByRole("region", { name: "Apply by itself" })).toBeNull(),
		);
	});

	it("groups the matches that wait, and accepts a group only after its sample was shown", async () => {
		const person = userEvent.setup();
		server.withBook("Emma");
		const book = server.books[0] as BookDetail;
		const sample = {
			book,
			matches: [
				{
					matchId: "m1",
					provider: "openlibrary",
					id: "m1",
					score: 0.84,
					title: "Emma",
					publisher: "Penguin",
					contributors: [{ name: "Jane Austen", role: "author" as const }],
					tags: [],
					identifiers: [],
				},
			],
		};
		server.review = [sample];
		server.autoMatches = {
			accept: 4,
			settle: 3,
			dismiss: 2,
			books: 9,
			capped: false,
			groups: [{ provider: "openlibrary", band: 8, matches: 31, sample: [sample] }],
		};
		renderApp("/review");
		const rule = await screen.findByRole("region", { name: "Review by rule" });
		expect(rule).toHaveTextContent(
			"Would take fields from 4 matches (3 wholly) and dismiss 2, of 9 books.",
		);
		const group = within(rule).getByRole("listitem", { name: "openlibrary, score 80 to 89%" });
		expect(group).toHaveTextContent("Matches: 31");
		expect(
			within(group).getByRole("button", { name: "Accept the group: openlibrary, score 80 to 89%" }),
		).toBeDisabled();

		await person.click(within(group).getByRole("button", { name: "Show a sample" }));
		expect(await within(group).findByRole("button", { name: "Emma" })).toBeInTheDocument();
		expect(within(group).getByText(/84% match/)).toBeInTheDocument();
		await person.click(
			within(group).getByRole("button", { name: "Accept the group: openlibrary, score 80 to 89%" }),
		);
		expect(group).toHaveTextContent("Run it on 31?");
		await person.click(within(group).getByRole("button", { name: "Yes, run it on 31" }));
		await waitFor(() =>
			expect(
				server.requests.find((r) => r.path === "/curation/matches" && r.method === "POST")?.body,
			).toEqual({ dryRun: false, provider: "openlibrary", band: 8 }),
		);
	});

	it("does a dry run over the matches", async () => {
		const person = userEvent.setup();
		server.autoMatches = { accept: 1, settle: 1, dismiss: 0, books: 1, capped: true, groups: [] };
		renderApp("/review");
		const rule = await screen.findByRole("region", { name: "Review by rule" });
		expect(rule).toHaveTextContent("among the first 1 books");
		await person.click(within(rule).getByRole("button", { name: "Dry run: matches" }));
		await waitFor(() =>
			expect(
				server.requests.find((r) => r.path === "/curation/matches" && r.method === "POST")?.body,
			).toEqual({ dryRun: true }),
		);
	});
});

describe("joining a book read but not owned to the library's book", () => {
	it("moves the reading to the book picked and can take it back", async () => {
		const person = userEvent.setup();
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Emma", { contributors: [{ name: "Jane Austen", role: "author" }] })
			.withBook("Emma (Penguin Classics)", { placeholder: true, reading: { status: "completed" } });
		renderApp("/books/book-2");
		await person.click(await screen.findByRole("button", { name: "This is a book of the library" }));
		await person.type(screen.getByRole("searchbox", { name: "Find the library's book" }), "emma");
		await person.click(await screen.findByRole("button", { name: "Join to Emma" }));
		await waitFor(() =>
			expect(server.requests.find((r) => r.path === "/books/book-2/join-library-book")?.body).toEqual({
				book: "book-1",
			}),
		);
		const notice = await screen.findByRole("status");
		expect(notice).toHaveTextContent("was joined to this one");
		await person.click(within(notice).getByRole("button", { name: "Undo" }));
		await waitFor(() =>
			expect(server.requests.some((r) => r.path === "/placeholder-joins/join-book-2/undo")).toBe(true),
		);
	});
});

describe("highlights and notes", () => {
	function withEpub() {
		server
			.withAccount("Rita", "a long password", "reader")
			.signedInAs("Rita")
			.withLibrary("Novels")
			.withBook("Persuasion", {
				contributors: [{ name: "Jane Austen", role: "author" }],
				files: [
					{
						id: "file-1",
						kind: "ebook",
						format: "epub",
						name: "Persuasion.epub",
						size: 200_000,
						missing: false,
						drm: false,
						extractState: "done",
					},
				],
			});
	}
	const made = (over: Partial<(typeof server.annotations)[number]> = {}) => ({
		id: "a-1",
		bookId: "book-1",
		bookTitle: "Persuasion",
		bookAuthors: ["Jane Austen"],
		fileId: "file-1",
		kind: "cfi",
		locator: "epubcfi(/6/4!/4/2/1:0)",
		passage: "There is nothing so interesting as a vanity",
		color: "green",
		chapter: "Two",
		clientId: "web",
		createdAt: "2026-03-01T10:00:00Z",
		updatedAt: "2026-03-01T10:00:00Z",
		...over,
	});

	it("keeps text selected in the EPUB reader as a highlight with a note, and draws it", async () => {
		const person = userEvent.setup();
		withEpub();
		const { router } = renderApp("/books/book-1");
		await person.click(
			await screen.findByRole("link", { name: "Read Persuasion.epub" }),
		);
		expect(router.state.location.pathname).toBe("/books/book-1/read/file-1");
		await screen.findByText("0%");
		expect(screen.queryByRole("form", { name: "Highlight the selected text" })).toBeNull();
		// The reader listens once it knows who reads, which may come after the page.
		await waitFor(() => expect(ebook.listening).toBe(true));

		act(() =>
			ebook.select({
				cfi: "epubcfi(/6/4!/4/2/1:5)",
				text: "a truth universally acknowledged",
				fraction: 0.3,
				chapter: "Two",
			}),
		);
		const bar = await screen.findByRole("form", { name: "Highlight the selected text" });
		expect(within(bar).getByText("a truth universally acknowledged")).toBeInTheDocument();
		await person.click(within(bar).getByRole("radio", { name: "Blue" }));
		await person.type(within(bar).getByRole("textbox", { name: "Note" }), "Compare chapter one");
		await person.click(within(bar).getByRole("button", { name: "Highlight" }));

		await waitFor(() =>
			expect(server.annotations).toMatchObject([
				{
					kind: "cfi",
					fileId: "file-1",
					locator: "epubcfi(/6/4!/4/2/1:5)",
					passage: "a truth universally acknowledged",
					note: "Compare chapter one",
					color: "blue",
					chapter: "Two",
					fraction: 0.3,
				},
			]),
		);
		await waitFor(() =>
			expect(ebook.drawn).toEqual([{ cfi: "epubcfi(/6/4!/4/2/1:5)", color: "#60a5fa" }]),
		);
		expect(ebook.cleared).toBe(1);
		expect(screen.queryByRole("form", { name: "Highlight the selected text" })).toBeNull();

		await person.click(screen.getByRole("button", { name: "Highlights" }));
		const panel = await screen.findByRole("list", { name: "Highlights" });
		expect(within(panel).getByText("a truth universally acknowledged")).toBeInTheDocument();
		expect(within(panel).getByText(/Compare chapter one/)).toBeInTheDocument();
	});

	it("keeps the bar when the selection goes as it is pressed, and drops it when it goes alone", async () => {
		const person = userEvent.setup();
		withEpub();
		renderApp("/books/book-1/read/file-1");
		await screen.findByText("0%");
		await waitFor(() => expect(ebook.listening).toBe(true));
		act(() => ebook.select({ cfi: "epubcfi(/6/2)", text: "first words" }));
		const bar = await screen.findByRole("form", { name: "Highlight the selected text" });
		act(() => ebook.select(undefined));
		await waitFor(() =>
			expect(screen.queryByRole("form", { name: "Highlight the selected text" })).toBeNull(),
		);
		act(() => ebook.select({ cfi: "epubcfi(/6/2)", text: "second words" }));
		const again = await screen.findByRole("form", { name: "Highlight the selected text" });
		fireEvent.pointerDown(again);
		act(() => ebook.select(undefined));
		expect(screen.getByRole("form", { name: "Highlight the selected text" })).toBe(again);
		await person.click(within(again).getByRole("button", { name: "Cancel" }));
		expect(screen.queryByRole("form", { name: "Highlight the selected text" })).toBeNull();
		expect(bar).not.toBe(again);
	});

	it("draws the highlights of the file and lists them, a tap on one opens the list", async () => {
		const person = userEvent.setup();
		withEpub();
		server.annotations = [
			made(),
			made({ id: "a-2", kind: "xpointer", locator: "/body/DocFragment[3]/p", passage: "From KOReader", fileId: "file-1", clientId: "koreader:T1" }),
			made({ id: "a-3", fileId: "file-9", locator: "epubcfi(/6/8)", passage: "In another file" }),
		];
		renderApp("/books/book-1/read/file-1");
		await screen.findByText("0%");
		await waitFor(() =>
			expect(ebook.drawn).toEqual([{ cfi: "epubcfi(/6/4!/4/2/1:0)", color: "#4ade80" }]),
		);
		act(() => ebook.tap("epubcfi(/6/4!/4/2/1:0)"));
		const panel = await screen.findByRole("list", { name: "Highlights" });
		expect(within(panel).getAllByRole("listitem")).toHaveLength(3);
		await person.click(within(panel).getAllByRole("button", { name: "Show in the book" })[0] as HTMLElement);
		await waitFor(() => expect(screen.getByRole("region", { name: "Pages of Persuasion" })).toBeInTheDocument());
	});

	it("draws a highlight over a page of a PDF where it has rectangles", async () => {
		withEpub();
		server.annotations = [
			made({
				id: "p-1",
				kind: "pdf",
				locator: "page:1",
				page: 1,
				fileId: "file-1",
				rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.02 }],
			}),
		];
		const book = server.books[0];
		if (book) book.files[0] = { ...book.files[0], format: "pdf", name: "Persuasion.pdf" } as (typeof book.files)[number];
		renderApp("/books/book-1/read/file-1?page=1");
		const layer = await screen.findByTestId("highlight-layer");
		await waitFor(() => expect(layer.querySelectorAll("[data-highlight=p-1]")).toHaveLength(1));
		expect(layer.querySelector("[data-highlight=p-1]")).toHaveStyle({ left: "10%", top: "20%" });
	});

	it("lists every highlight, searches them, changes a note and deletes one", async () => {
		const person = userEvent.setup();
		withEpub();
		server.annotations = [
			made(),
			made({ id: "a-2", bookTitle: "Emma", passage: "Vanity working on a weak head", note: "Mr Knightley", color: "yellow" }),
		];
		const { router } = renderApp("/highlights");
		const list = await screen.findByRole("list", { name: "Highlights" });
		expect(within(list).getAllByRole("listitem")).toHaveLength(2);
		expect(screen.getByRole("link", { name: "Export as Markdown" })).toHaveAttribute(
			"href",
			"/api/v1/annotations/export.md",
		);
		expect(screen.getByRole("link", { name: "Export as CSV" })).toHaveAttribute(
			"href",
			"/api/v1/annotations/export.csv",
		);

		await person.type(screen.getByRole("searchbox", { name: "Search your highlights and notes" }), "weak head");
		await person.click(screen.getByRole("button", { name: "Search" }));
		await waitFor(() => expect(router.state.location.search).toEqual({ q: "weak head" }));
		await waitFor(() =>
			expect(within(screen.getByRole("list", { name: "Highlights" })).getAllByRole("listitem")).toHaveLength(1),
		);
		expect(screen.getByRole("link", { name: "Export as CSV" })).toHaveAttribute(
			"href",
			"/api/v1/annotations/export.csv?q=weak+head",
		);

		await person.click(screen.getByRole("button", { name: "Edit note" }));
		const note = screen.getByRole("textbox", { name: "Note" });
		await person.clear(note);
		await person.type(note, "Emma Woodhouse");
		await person.click(screen.getByRole("button", { name: "Save note" }));
		await waitFor(() => expect(server.annotations[1]?.note).toBe("Emma Woodhouse"));

		await person.click(await screen.findByRole("button", { name: "Delete" }));
		await person.click(screen.getByRole("button", { name: "Delete highlight" }));
		await waitFor(() => expect(server.annotations).toHaveLength(1));
		expect(await screen.findByText("No highlight matches.")).toBeInTheDocument();
	});

	it("shows a book's highlights on its page, and says so when there are none", async () => {
		withEpub();
		const { unmount } = renderApp("/books/book-1");
		await screen.findByRole("heading", { name: "Persuasion" });
		expect(screen.queryByRole("heading", { name: "Highlights" })).toBeNull();
		unmount();
		server.annotations = [made()];
		renderApp("/books/book-1");
		const section = await screen.findByRole("heading", { name: "Highlights" });
		const region = section.closest("section") as HTMLElement;
		expect(within(region).getByText("There is nothing so interesting as a vanity")).toBeInTheDocument();
		expect(within(region).getByRole("link", { name: "Export as CSV" })).toHaveAttribute(
			"href",
			"/api/v1/annotations/export.csv?book=book-1",
		);
	});

	it("offers the page in the navigation to anyone who may keep personal things", async () => {
		withEpub();
		renderApp("/");
		expect(await screen.findByRole("link", { name: "Highlights" })).toHaveAttribute("href", "/highlights");
	});
});
