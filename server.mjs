// Employees: time entries, billable hours and payroll, with time pulled from timesheet.io.
// Ledger loads this file at startup and calls register(ctx).
import { TimesheetError, addSeconds, checkKey, createTask, deleteTask, profile, readTask, spanSeconds, tasksSince, updateTask, zoneOffset } from "./lib/timesheet.mjs";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^\d{1,15}$/;
const CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const MAX_CENTS = 100_000_000_00;
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const hours = (minutes) => (Number(minutes) / 60).toFixed(2);

/** @param {any} ctx */
export default async function register(ctx) {
	const S = ctx.schema;
	const q = (sql, params) => ctx.db.query(sql, params);
	const bad = (message) => new ctx.HttpError(422, message);

	// ---- input checks -----------------------------------------------------
	// A day that exists: Date.parse alone takes 2026-02-31 (as 3 March), and PostgreSQL has no year 0.
	const isDate = (v) => {
		if (typeof v !== "string" || !DATE.test(v) || v < "0001") return false;
		const t = Date.parse(`${v}T00:00:00Z`);
		return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
	};
	const reqDate = (v, name) => {
		if (!isDate(v)) throw bad(`${name} must be a date (YYYY-MM-DD)`);
		return v;
	};
	const text = (v, name, max, required = false) => {
		if (v === undefined || v === null) v = "";
		if (typeof v !== "string") throw bad(`${name} must be text`);
		v = v.trim();
		if (v.length > max) throw bad(`${name} must be at most ${max} characters`);
		if (required && v === "") throw bad(`${name} is required`);
		return v;
	};
	const cents = (v, name) => {
		if (typeof v === "string" && /^\d+$/.test(v)) v = Number(v);
		if (!Number.isInteger(v) || v < 0 || v > MAX_CENTS) throw bad(`${name} must be a whole number of cents, 0 or more`);
		return v;
	};
	const percent = (v, name) => {
		if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100) throw bad(`${name} must be a number from 0 to 100`);
		return Math.round(v * 100) / 100;
	};
	const bool = (v, name) => {
		if (typeof v !== "boolean") throw bad(`${name} must be true or false`);
		return v;
	};
	const idOf = (v, name) => {
		if (typeof v === "number" && Number.isInteger(v) && v > 0) v = String(v);
		if (typeof v !== "string" || !ID.test(v)) throw bad(`${name} must be an id`);
		return v;
	};
	const paramId = (req, what) => {
		if (!ID.test(req.params.id)) throw new ctx.HttpError(404, `no such ${what}`);
		return req.params.id;
	};
	const body = (req) => (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {});
	const account = (v, name) => {
		if (typeof v !== "string" || !CODE.test(v.trim())) throw bad(`Choose the ${name}.`);
		return v.trim();
	};
	/** The account to post to: what the request chose, else the setting. A first choice is remembered. */
	async function pickAccounts(b, settings, wanted) {
		const out = {};
		const remember = {};
		for (const [key, name] of Object.entries(wanted)) {
			out[key] = account(b[key] ?? settings[key], name);
			if (!settings[key]) remember[key] = out[key];
		}
		if (Object.keys(remember).length) await ctx.settings.set(remember).catch((e) => ctx.log.warn("could not remember accounts", { error: String(e?.message ?? e) }));
		return out;
	}
	const currencyOf = (settings) => (settings.currency === "USD" ? "USD" : "CAD");

	// ---- employees --------------------------------------------------------
	const EMP = `id, name, email, employee_number, pay_type, pay_rate_cents, bill_rate_cents, withholding_percent::float8 AS withholding_percent,
		employer_cost_percent::float8 AS employer_cost_percent, timesheet_user_id, is_active, notes, created_at, updated_at`;

	function employeeFields(b, partial) {
		const f = {};
		if (!partial || b.name !== undefined) f.name = text(b.name, "name", 200, true);
		if (b.email !== undefined) f.email = text(b.email, "email", 200);
		if (b.employee_number !== undefined) f.employee_number = text(b.employee_number, "employee number", 100);
		if (b.pay_type !== undefined) {
			if (b.pay_type !== "hourly" && b.pay_type !== "salary") throw bad("pay type must be hourly or salary");
			f.pay_type = b.pay_type;
		}
		if (b.pay_rate_cents !== undefined) f.pay_rate_cents = cents(b.pay_rate_cents, "pay rate");
		if (b.bill_rate_cents !== undefined) f.bill_rate_cents = cents(b.bill_rate_cents, "billing rate");
		if (b.withholding_percent !== undefined) f.withholding_percent = percent(b.withholding_percent, "withholding %");
		if (b.employer_cost_percent !== undefined) f.employer_cost_percent = percent(b.employer_cost_percent, "employer cost %");
		if (b.is_active !== undefined) f.is_active = bool(b.is_active, "active");
		if (b.notes !== undefined) f.notes = text(b.notes, "notes", 2000);
		return f;
	}
	const nameTaken = (e) => (e?.code === "23505" ? new ctx.HttpError(409, "An employee with that name already exists.") : e);

	ctx.route("GET", "/employees", async () => {
		const { rows } = await q(`SELECT ${EMP} FROM ${S}.employees ORDER BY is_active DESC, lower(name)`);
		return { data: rows };
	});

	ctx.route("POST", "/employees", async (req) => {
		const f = employeeFields(body(req), false);
		const keys = Object.keys(f);
		try {
			const { rows } = await q(
				`INSERT INTO ${S}.employees (${keys.join(", ")}, created_by) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}, $${keys.length + 1}) RETURNING ${EMP}`,
				[...keys.map((k) => f[k]), req.user.username],
			);
			return ctx.response(201, rows[0]);
		} catch (e) {
			throw nameTaken(e);
		}
	});

	ctx.route("PATCH", "/employees/:id", async (req) => {
		const id = paramId(req, "employee");
		const f = employeeFields(body(req), true);
		const keys = Object.keys(f);
		if (keys.length === 0) throw bad("nothing to change");
		try {
			const { rows } = await q(`UPDATE ${S}.employees SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")}, updated_at = now() WHERE id = $1 RETURNING ${EMP}`, [
				id,
				...keys.map((k) => f[k]),
			]);
			if (rows.length === 0) throw new ctx.HttpError(404, "no such employee");
			if (f.bill_rate_cents !== undefined || f.name !== undefined) {
				await q(`UPDATE ${S}.time_entries t SET clearing_status = 'pending' WHERE t.employee_id = $1 AND t.billable AND ${UNBILLED}`, [id]);
				await clearingFor(req);
			}
			await refreshTodos();
			return rows[0];
		} catch (e) {
			throw nameTaken(e);
		}
	});

	// ---- customers (Ledger's shared entity list) and projects ----------------
	async function customerNames() {
		const list = await ctx.entities.list({ role: "customer", includeInactive: true });
		return new Map(list.map((c) => [String(c.id), c]));
	}
	async function customer(id) {
		try {
			return await ctx.entities.get(Number(id));
		} catch {
			throw bad("That customer isn't in Ledger's entity list any more. Choose another.");
		}
	}

	ctx.route("GET", "/customers", async () => {
		const list = await ctx.entities.list({ role: "customer" });
		return { data: list.map((c) => ({ id: c.id, name: c.name })) };
	});

	ctx.route("POST", "/customers", async (req) => {
		const name = text(body(req).name, "customer name", 200, true);
		const c = await ctx.entities.ensure(name, "customer");
		return ctx.response(201, { id: c.id, name: c.name });
	});

	const PROJ = `id, name, customer_entity_id, bill_rate_cents, timesheet_project_id, timesheet_project_name, timesheet_client_name, ledger_project_id, is_active, created_at`;

	async function projectFields(b, partial) {
		const f = {};
		if (!partial || b.name !== undefined) f.name = text(b.name, "name", 200, true);
		if (b.customer_entity_id !== undefined) f.customer_entity_id = b.customer_entity_id === null ? null : (await customer(idOf(b.customer_entity_id, "customer"))).id;
		if (b.bill_rate_cents !== undefined) f.bill_rate_cents = b.bill_rate_cents === null ? null : cents(b.bill_rate_cents, "billing rate");
		if (b.is_active !== undefined) f.is_active = bool(b.is_active, "active");
		return f;
	}

	ctx.route("GET", "/projects", async () => {
		const [{ rows }, names] = await Promise.all([q(`SELECT ${PROJ} FROM ${S}.projects ORDER BY is_active DESC, lower(name), id`), customerNames()]);
		// A customer id that a restore left pointing nowhere shows as no customer.
		const shared = new Map((ctx.projects && rows.some((p) => p.ledger_project_id !== null) ? await ctx.projects.list({ status: "all" }) : []).map((lp) => [String(lp.id), lp]));
		return {
			data: rows.map((p) => {
				const lp = p.ledger_project_id === null ? null : shared.get(String(p.ledger_project_id));
				return {
					...p,
					customer_name: names.get(String(p.customer_entity_id))?.name ?? null,
					// The Ledger project it stands for; { missing: true } when a restore or root mode left it pointing nowhere.
					ledger_project: p.ledger_project_id === null ? null : lp ? { id: lp.id, name: lp.name, code: lp.code, status: lp.status } : { id: p.ledger_project_id, missing: true },
				};
			}),
		};
	});

	// ---- Ledger's shared projects (Ledger 0.46.0) -------------------------------------------------
	// A project here can stand for one in Ledger's Projects list (ctx.projects), which every module
	// shares: its name and customer are then Ledger's, edited there or through this module, and copied
	// here so posting and filtering keep working. Its billing rate, active flag and timesheet.io link stay
	// here. On an older Ledger (no ctx.projects) all of this is off and projects are this module's own.
	const sharedProjects = () => Boolean(ctx.projects);
	const needShared = () => {
		if (!ctx.projects) throw new ctx.HttpError(409, "This Ledger has no shared projects yet: update Ledger to 0.46.0 or later.");
	};

	/** Copies the name and customer of Ledger projects onto the projects here that stand for them; their billable hours are posted again when either changed. */
	async function followLedgerProjects(ledgerProjectIds = null, req = null) {
		if (!ctx.projects) return 0;
		const { rows } = await q(
			`SELECT id, name, customer_entity_id, ledger_project_id FROM ${S}.projects WHERE ledger_project_id IS NOT NULL AND ($1::bigint[] IS NULL OR ledger_project_id = ANY($1::bigint[]))`,
			[ledgerProjectIds],
		);
		const changed = [];
		const cache = new Map();
		for (const r of rows) {
			const key = String(r.ledger_project_id);
			if (!cache.has(key)) cache.set(key, await ctx.projects.get(Number(r.ledger_project_id)).catch(() => null));
			const lp = cache.get(key);
			if (!lp) continue; // gone for now (a restore, root mode): keep what was copied
			const customer = lp.entity_id === null ? null : String(lp.entity_id);
			const name = lp.name.slice(0, 200);
			if (r.name === name && (r.customer_entity_id === null ? null : String(r.customer_entity_id)) === customer) continue;
			await q(`UPDATE ${S}.projects SET name = $2, customer_entity_id = $3 WHERE id = $1`, [r.id, name, customer]);
			changed.push(r.id);
		}
		if (changed.length) {
			await q(`UPDATE ${S}.time_entries t SET clearing_status = 'pending' WHERE t.project_id = ANY($1::bigint[]) AND t.billable AND ${UNBILLED}`, [changed]);
			if (req) await clearingFor(req);
			else await clearingInBackground();
			await refreshTodos();
		}
		return changed.length;
	}

	/** The project here stands for the Ledger project from now on (null: for none, it keeps the name and customer it has). */
	async function linkLedgerProject(id, ledgerProjectId, req) {
		const { rowCount } = await q(`UPDATE ${S}.projects SET ledger_project_id = $2 WHERE id = $1`, [id, ledgerProjectId]);
		if (!rowCount) throw new ctx.HttpError(404, "no such project");
		if (ledgerProjectId !== null) await followLedgerProjects([ledgerProjectId], req);
		await refreshTodos();
	}

	/** Puts a project here in Ledger's Projects (or finds the one there of that name and customer) and links them. → the Ledger project. */
	async function addToLedger(p, req) {
		const customer = p.customer_entity_id === null ? null : await ctx.entities.get(Number(p.customer_entity_id)).catch(() => null);
		const entityId = customer?.is_customer && customer.is_active !== false ? Number(customer.id) : null;
		const lp = await ctx.projects.ensure(p.name, entityId);
		await linkLedgerProject(p.id, lp.id, req);
		return lp;
	}

	ctx.route("GET", "/ledger-projects", async () => {
		if (!ctx.projects) return { available: false, data: [] };
		return { available: true, data: (await ctx.projects.list({ status: "all" })).map((lp) => ({ id: lp.id, name: lp.name, code: lp.code, status: lp.status, entity_id: lp.entity_id, customer_name: lp.customer?.name ?? null })) };
	});

	// Links a project here to a Ledger project: { ledger_project_id } (a Ledger project's id; null: none; "new": put this one in Ledger's Projects).
	ctx.route("POST", "/projects/:id/ledger-project", async (req) => {
		needShared();
		const id = paramId(req, "project");
		const { rows } = await q(`SELECT ${PROJ} FROM ${S}.projects WHERE id = $1`, [id]);
		if (!rows.length) throw new ctx.HttpError(404, "no such project");
		const b = body(req).ledger_project_id;
		if (b === "new") await addToLedger(rows[0], req);
		else if (b === null) await linkLedgerProject(id, null, req);
		else {
			const lp = await ctx.projects.get(idOf(b, "Ledger project")).catch(() => null);
			if (!lp) throw bad("That project isn't in Ledger's Projects any more. Choose another.");
			await linkLedgerProject(id, lp.id, req);
		}
		return (await q(`SELECT ${PROJ} FROM ${S}.projects WHERE id = $1`, [id])).rows[0];
	});

	// Moves the management of the projects here that aren't in Ledger's Projects yet there (a person asks
	// for it): each is added to Ledger's list (or matched to the one there of the same name and customer).
	ctx.route("POST", "/projects/to-ledger", async (req) => {
		needShared();
		const { rows } = await q(`SELECT ${PROJ} FROM ${S}.projects WHERE ledger_project_id IS NULL ORDER BY id`);
		let added = 0;
		const failed = [];
		for (const p of rows) {
			try {
				await addToLedger(p, req);
				added++;
			} catch (e) {
				failed.push(`${p.name}: ${e?.message ?? e}`);
			}
		}
		return { added, failed };
	});

	if (ctx.projects)
		ctx.projects.onChange(async (c) => {
			if (c.module_id === ctx.id) return; // the module's own changes are copied where it makes them
			await followLedgerProjects([c.project_id]).catch((e) => ctx.log.warn("could not follow a project change", { project: c.project_id, error: String(e?.message ?? e) }));
		});

	ctx.route("POST", "/projects", async (req) => {
		const b = body(req);
		const f = await projectFields(b, false);
		// With Ledger's shared projects a new project goes to Ledger's Projects too (or stands for the one
		// chosen there, ledger_project_id), so every module sees it. local_only: true keeps it here only.
		if (ctx.projects && b.local_only !== true) {
			let lp;
			if (b.ledger_project_id !== undefined && b.ledger_project_id !== null) {
				lp = await ctx.projects.get(idOf(b.ledger_project_id, "Ledger project")).catch(() => null);
				if (!lp) throw bad("That project isn't in Ledger's Projects any more. Choose another.");
			} else lp = await ctx.projects.ensure(f.name, f.customer_entity_id ?? null);
			Object.assign(f, { name: lp.name.slice(0, 200), customer_entity_id: lp.entity_id, ledger_project_id: lp.id });
		}
		const keys = Object.keys(f);
		const { rows } = await q(
			`INSERT INTO ${S}.projects (${keys.join(", ")}, created_by) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}, $${keys.length + 1}) RETURNING ${PROJ}`,
			[...keys.map((k) => f[k]), req.user.username],
		);
		return ctx.response(201, rows[0]);
	});

	ctx.route("PATCH", "/projects/:id", async (req) => {
		const id = paramId(req, "project");
		const f = await projectFields(body(req), true);
		let keys = Object.keys(f);
		if (keys.length === 0) throw bad("nothing to change");
		// A project that stands for one in Ledger's Projects: its name and customer are changed there.
		const linked = (await q(`SELECT ledger_project_id FROM ${S}.projects WHERE id = $1`, [id])).rows[0]?.ledger_project_id ?? null;
		if (linked !== null && ctx.projects && (f.name !== undefined || f.customer_entity_id !== undefined)) {
			const change = {};
			if (f.name !== undefined) change.name = f.name;
			if (f.customer_entity_id !== undefined) change.entity_id = f.customer_entity_id === null ? null : Number(f.customer_entity_id);
			const lp = await ctx.projects.update(Number(linked), change).catch((e) => {
				throw e?.status === 404 ? bad("Its project isn't in Ledger's Projects any more: link it to another, or to none.") : e;
			});
			f.name = lp.name.slice(0, 200);
			f.customer_entity_id = lp.entity_id;
			// Other projects here that stand for the same Ledger project follow.
			await q(`UPDATE ${S}.projects SET name = $2, customer_entity_id = $3 WHERE ledger_project_id = $1 AND id <> $4`, [linked, f.name, f.customer_entity_id, id]);
			await q(`UPDATE ${S}.time_entries t SET clearing_status = 'pending' FROM ${S}.projects p WHERE p.id = t.project_id AND p.ledger_project_id = $1 AND t.billable AND ${UNBILLED}`, [linked]);
			keys = Object.keys(f);
		}
		const { rows } = await q(`UPDATE ${S}.projects SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")} WHERE id = $1 RETURNING ${PROJ}`, [id, ...keys.map((k) => f[k])]);
		if (rows.length === 0) throw new ctx.HttpError(404, "no such project");
		// A customer chosen for a timesheet.io client's project goes to that client's other projects that have none yet.
		const also = f.customer_entity_id && rows[0].timesheet_client_name
			? (await q(`UPDATE ${S}.projects SET customer_entity_id = $2 WHERE id <> $1 AND customer_entity_id IS NULL AND ledger_project_id IS NULL AND timesheet_client_name = $3 RETURNING id`, [id, f.customer_entity_id, rows[0].timesheet_client_name])).rows.map((r) => r.id)
			: [];
		if (f.customer_entity_id !== undefined || f.bill_rate_cents !== undefined || f.name !== undefined) {
			await q(`UPDATE ${S}.time_entries t SET clearing_status = 'pending' WHERE t.project_id = ANY($1::bigint[]) AND t.billable AND ${UNBILLED}`, [[id, ...also]]);
			await clearingFor(req);
		}
		await refreshTodos();
		return { ...rows[0], also_billed: also.length };
	});

	// Links a project from timesheet.io (:id) to one made in Ledger (project_id): its time moves there,
	// and from then on its tasks are pulled into that project and the Ledger project's time is sent to
	// timesheet.io under it. The Ledger project keeps its name, customer and rate (it takes the timesheet.io
	// project's where it has none); the timesheet.io project's own row goes. To bill a timesheet.io
	// project to a customer instead, choose the customer on the project itself (PATCH).
	ctx.route("POST", "/projects/:id/link", async (req) => {
		const id = paramId(req, "project");
		const to = idOf(body(req).project_id, "project");
		if (to === id) throw bad("Choose another project to link it to.");
		const { rows: pair } = await q(`SELECT id, name, timesheet_project_id FROM ${S}.projects WHERE id = ANY($1::bigint[])`, [[id, to]]);
		const from = pair.find((p) => String(p.id) === String(id));
		const into = pair.find((p) => String(p.id) === String(to));
		if (!from) throw new ctx.HttpError(404, "no such project");
		if (!into) throw bad("no such project to link it to");
		if (!from.timesheet_project_id) throw bad(`${from.name} isn't a timesheet.io project: only those are linked to a project in Ledger.`);
		if (into.timesheet_project_id) throw new ctx.HttpError(409, `${into.name} is already linked to a timesheet.io project.`);
		// One statement, so it happens whole or not at all: the time moves, the timesheet.io project's row
		// goes and the Ledger project takes its timesheet.io link (the delete runs first: it feeds the update).
		const { rows } = await q(
			`WITH moved AS (UPDATE ${S}.time_entries SET project_id = $2, updated_at = now() WHERE project_id = $1 RETURNING id),
			gone AS (DELETE FROM ${S}.projects WHERE id = $1 AND timesheet_project_id IS NOT NULL RETURNING *)
			UPDATE ${S}.projects p SET timesheet_project_id = g.timesheet_project_id, timesheet_project_name = g.timesheet_project_name, timesheet_client_name = g.timesheet_client_name,
				customer_entity_id = COALESCE(p.customer_entity_id, g.customer_entity_id), bill_rate_cents = COALESCE(p.bill_rate_cents, g.bill_rate_cents),
				ledger_project_id = COALESCE(p.ledger_project_id, g.ledger_project_id),
				is_active = p.is_active OR g.is_active
			FROM gone g WHERE p.id = $2 AND p.timesheet_project_id IS NULL
			RETURNING ${PROJ.split(", ").map((c) => `p.${c}`).join(", ")}, (SELECT count(*)::int FROM moved) AS moved`,
			[id, to],
		);
		if (rows.length === 0) throw new ctx.HttpError(409, "One of the projects just changed. Try again.");
		// Customer and rate may differ: the moved billable hours go to the clearing account again. The Ledger
		// project's own time that stayed in Ledger only (it had no timesheet.io project) is sent there now.
		await q(`UPDATE ${S}.time_entries t SET clearing_status = 'pending' WHERE t.project_id = $1 AND t.billable AND ${UNBILLED}`, [to]);
		await q(`UPDATE ${S}.time_entries SET push_status = 'pending', push_error = '' WHERE project_id = $1 AND push_status = 'ledger_only'`, [to]);
		await clearingFor(req);
		pushSoon(req);
		await refreshTodos();
		return rows[0];
	});

	// ---- time entries -------------------------------------------------------
	// What an hour of this entry is charged at: its own rate, else the project's, else the employee's.
	const RATE = `COALESCE(t.bill_rate_cents, p.bill_rate_cents, e.bill_rate_cents, 0)`;
	// Not billed: neither on a billing here nor tagged "billed" by someone else (shared tags, below).
	const UNBILLED = `t.billing_id IS NULL AND t.billed_tag_entry_id IS NULL`;
	const TIME = `t.id, t.employee_id, e.name AS employee_name, t.project_id, p.name AS project_name, p.customer_entity_id, t.work_date, t.minutes,
		t.description, t.billable, t.bill_rate_cents, t.source, t.billing_id, t.pay_run_id, t.push_status, t.push_error, t.timesheet_task_id IS NOT NULL AS in_timesheet, t.billing_journal_entry_id, t.billed_tag_entry_id, t.billing_paid, t.clearing_status, t.clearing_error, t.clearing_entry_id,
		COALESCE(t.billed_rate_cents, ${RATE}) AS rate_cents,
		COALESCE(t.billed_amount_cents, round(t.minutes * ${RATE} / 60.0)::bigint) AS amount_cents
		FROM ${S}.time_entries t JOIN ${S}.employees e ON e.id = t.employee_id LEFT JOIN ${S}.projects p ON p.id = t.project_id`;

	ctx.route("GET", "/time", async (req) => {
		const where = [];
		const params = [];
		const add = (sql, v) => {
			params.push(v);
			where.push(sql.replace("?", `$${params.length}`));
		};
		const g = (k) => req.query.get(k);
		if (g("from")) add("t.work_date >= ?", reqDate(g("from"), "from"));
		if (g("to")) add("t.work_date <= ?", reqDate(g("to"), "to"));
		if (g("employee_id")) add("t.employee_id = ?", idOf(g("employee_id"), "employee"));
		if (g("show") === "billable") where.push(`t.billable AND ${UNBILLED}`);
		if (g("show") === "unpaid") where.push("t.pay_run_id IS NULL");
		if (g("show") === "billed") where.push("(t.billing_id IS NOT NULL OR t.billed_tag_entry_id IS NOT NULL)");
		if (g("show") === "in_clearing") where.push(`t.clearing_status = 'posted' AND ${UNBILLED}`);
		const { rows } = await q(`SELECT ${TIME} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY t.work_date DESC, t.id DESC LIMIT 1000`, params);
		return { data: rows };
	});

	// Hours per day and employee, for the calendar.
	ctx.route("GET", "/calendar", async (req) => {
		const from = req.query.get("from") ? reqDate(req.query.get("from"), "from") : daysAgo(31);
		const to = req.query.get("to") ? reqDate(req.query.get("to"), "to") : today();
		if (to < from || Date.parse(to) - Date.parse(from) > 800 * 86_400_000) throw bad("choose up to 800 days, from before to");
		const params = [from, to];
		const where = ["t.work_date BETWEEN $1 AND $2"];
		const add = (sql, v) => {
			params.push(v);
			where.push(sql.replace("?", `$${params.length}`));
		};
		const g = (k) => req.query.get(k);
		if (g("employee_id")) add("t.employee_id = ?", idOf(g("employee_id"), "employee"));
		if (g("project_id") === "none") where.push("t.project_id IS NULL");
		else if (g("project_id")) add("t.project_id = ?", idOf(g("project_id"), "project"));
		if (g("customer_id")) add("p.customer_entity_id = ?", idOf(g("customer_id"), "customer"));
		const SHOW = { billable: "t.billable", not_billable: "NOT t.billable", unbilled: `t.billable AND ${UNBILLED}`, billed: "(t.billing_id IS NOT NULL OR t.billed_tag_entry_id IS NOT NULL)", unpaid: "t.pay_run_id IS NULL" };
		if (g("show")) {
			if (!SHOW[g("show")]) throw bad(`show must be one of ${Object.keys(SHOW).join(", ")}`);
			where.push(SHOW[g("show")]);
		}
		const { rows } = await q(
			`SELECT t.work_date, t.employee_id, e.name AS employee_name, sum(t.minutes)::int AS minutes, COALESCE(sum(t.minutes) FILTER (WHERE t.billable), 0)::int AS billable_minutes
			FROM ${S}.time_entries t JOIN ${S}.employees e ON e.id = t.employee_id LEFT JOIN ${S}.projects p ON p.id = t.project_id
			WHERE ${where.join(" AND ")}
			GROUP BY t.work_date, t.employee_id, e.name ORDER BY t.work_date, sum(t.minutes) DESC, e.name`,
			params,
		);
		return { data: rows };
	});

	async function timeFields(b, partial) {
		const f = {};
		if (!partial || b.employee_id !== undefined) {
			f.employee_id = idOf(b.employee_id, "employee");
			const { rowCount } = await q(`SELECT 1 FROM ${S}.employees WHERE id = $1`, [f.employee_id]);
			if (!rowCount) throw bad("no such employee");
		}
		if (b.project_id !== undefined && b.project_id !== null && b.project_id !== "") {
			f.project_id = idOf(b.project_id, "project");
			const { rowCount } = await q(`SELECT 1 FROM ${S}.projects WHERE id = $1`, [f.project_id]);
			if (!rowCount) throw bad("no such project");
		} else if (b.project_id !== undefined) f.project_id = null;
		if (!partial || b.work_date !== undefined) f.work_date = reqDate(b.work_date, "date");
		if (!partial || b.minutes !== undefined) {
			if (!Number.isInteger(b.minutes) || b.minutes < 1 || b.minutes > 100000) throw bad("time must be between 1 minute and 100000 minutes");
			f.minutes = b.minutes;
		}
		if (b.description !== undefined) f.description = text(b.description, "description", 2000);
		if (b.billable !== undefined) f.billable = bool(b.billable, "billable");
		if (b.bill_rate_cents !== undefined) f.bill_rate_cents = b.bill_rate_cents === null ? null : cents(b.bill_rate_cents, "billing rate");
		return f;
	}

	ctx.route("POST", "/time", async (req) => {
		const f = await timeFields(body(req), false);
		const keys = Object.keys(f);
		const { rows } = await q(
			`INSERT INTO ${S}.time_entries (${keys.join(", ")}, created_by, push_status, clearing_status) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}, $${keys.length + 1}, 'pending', 'pending') RETURNING id`,
			[...keys.map((k) => f[k]), req.user.username],
		);
		await clearingFor(req);
		pushSoon(req);
		return ctx.response(201, { id: rows[0].id });
	});

	async function openEntry(id) {
		const { rows } = await q(`SELECT id, billing_id, pay_run_id, timesheet_task_id, billed_tag_entry_id, clearing_entry_id FROM ${S}.time_entries WHERE id = $1`, [id]);
		if (rows.length === 0) throw new ctx.HttpError(404, "no such time entry");
		if (rows[0].billed_tag_entry_id !== null) throw new ctx.HttpError(409, "This time is billed: its transaction is tagged Billed (an invoice bills it). Void that invoice to change it.");
		if (rows[0].billing_id !== null) throw new ctx.HttpError(409, "This time is already billed. Reverse the billing to change it.");
		if (rows[0].pay_run_id !== null) throw new ctx.HttpError(409, "This time is on a pay run. Delete or reverse the pay run to change it.");
		return rows[0];
	}

	// Root: change any entry, billed or paid too, through ctx.root (logged and reversible; not sent to timesheet.io).
	ctx.route("PATCH", "/time/:id/root", async (req) => {
		const id = paramId(req, "time entry");
		const { rowCount } = await q(`SELECT 1 FROM ${S}.time_entries WHERE id = $1`, [id]);
		if (!rowCount) throw new ctx.HttpError(404, "no such time entry");
		const f = await timeFields(body(req), true);
		if (Object.keys(f).length === 0) throw bad("nothing to change");
		return ctx.root.update(req, "time_entries", id, { ...f, updated_at: new Date().toISOString() }, `Employees: changed time entry ${id} (${Object.keys(f).join(", ")})`);
	});

	ctx.route("PATCH", "/time/:id", async (req) => {
		const id = paramId(req, "time entry");
		const entry = await openEntry(id);
		const f = await timeFields(body(req), true);
		const keys = Object.keys(f);
		if (keys.length === 0) throw bad("nothing to change");
		// The billing rate is Ledger's own; anything else is sent to timesheet.io (Ledger wins).
		const send = keys.some((k) => k !== "bill_rate_cents");
		const { rowCount } = await q(
			`UPDATE ${S}.time_entries SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")}, ${send ? "push_status = 'pending', push_error = '', " : ""}clearing_status = 'pending', updated_at = now()
			WHERE id = $1 AND billing_id IS NULL AND pay_run_id IS NULL AND billed_tag_entry_id IS NULL`,
			[id, ...keys.map((k) => f[k])],
		);
		if (rowCount === 0) throw new ctx.HttpError(409, "This time entry was just billed or paid.");
		await clearingFor(req);
		if (send) pushSoon(req);
		return { id: entry.id };
	});

	ctx.route("DELETE", "/time/:id", async (req) => {
		const id = paramId(req, "time entry");
		if (req.user.root) {
			// Root: any entry, billed or paid too, kept by Ledger so it can be put back. timesheet.io and the books are left alone.
			const { rows } = await q(`SELECT t.work_date, t.minutes, e.name FROM ${S}.time_entries t JOIN ${S}.employees e ON e.id = t.employee_id WHERE t.id = $1`, [id]);
			if (rows.length === 0) throw new ctx.HttpError(404, "no such time entry");
			return ctx.root.remove(req, "time_entries", id, `Employees: deleted ${hours(rows[0].minutes)} h of ${rows[0].name} on ${rows[0].work_date} (time entry ${id})`);
		}
		const entry = await openEntry(id);
		// Its billable hours leave the clearing account (and so Sales' billable items) before the entry goes.
		// Its task in timesheet.io is deleted too (queued, so a failed call is retried).
		const gone = await reverseThenDelete(id, entry.clearing_entry_id, `Reversal: billable hours of time entry ${id} (deleted)`, req.user, async () =>
			(
				await q(
					`WITH gone AS (DELETE FROM ${S}.time_entries WHERE id = $1 AND billing_id IS NULL AND pay_run_id IS NULL AND billed_tag_entry_id IS NULL RETURNING timesheet_task_id, clearing_entry_id),
					queued AS (INSERT INTO ${S}.timesheet_deletions (task_id, requested_by) SELECT timesheet_task_id, $2 FROM gone WHERE timesheet_task_id IS NOT NULL ON CONFLICT (task_id) DO NOTHING)
					SELECT timesheet_task_id, clearing_entry_id FROM gone`,
					[id, req.user.username],
				)
			).rows,
		);
		if (gone === null) throw new ctx.HttpError(409, "This time is billed: its transaction is tagged Billed (an invoice bills it). Void that invoice to change it.");
		if (gone.length === 0) {
			await clearingFor(req); // it stays, so its billable hours go back to the clearing account
			throw new ctx.HttpError(409, "This time entry was just billed or paid.");
		}
		if (entry.timesheet_task_id) pushSoon(req);
	});

	const money2 = (cents) => (Number(cents) / 100).toFixed(2);
	/** "2026-11-12 · Ana Silva · 7.00 h × 120.00 · Website rebuild: Task t2", the item an invoice shows. */
	const itemMemo = (t, c) =>
		[t.work_date, t.employee_name, `${hours(c.minutes)} h × ${money2(t.rate)}`, [t.project_name, t.description].filter(Boolean).join(": ")].filter(Boolean).join(" · ").slice(0, 500);

	// Billed hours sit in this module's clearing account (Ledger ≥ 0.20.0): made on first use, asked for
	// each time (people can renumber it), never stored. Each billed time entry is a debit (the billable
	// item) and an equal credit there, so it stays at zero and nothing is revenue until invoiced.
	const BILLABLE = { key: "billable", name: "Billable hours", type: "asset", description: "Made by the Employees module. Each billed time entry is a debit (the billable item, with the customer on the entry) and an equal credit here, so the balance stays at zero and nothing is revenue until the hours are invoiced. Add this account under Settings → Sales → Billable costs." };
	const billableAccount = async (currency) => (await ctx.ledger.clearingAccount({ ...BILLABLE, currency })).code;
	/** The clearing account if it has been made yet (without making it): { code, name } or null. */
	async function billableAccountIfMade(currency) {
		const a = (await ctx.ledger.clearingAccounts()).find((x) => x.module_id === ctx.id && x.module_key === BILLABLE.key && x.currency === currency);
		return a ? { code: a.code, name: a.name } : null;
	}

	// ---- billable hours in the clearing account, kept up to date by themselves ----------------------
	// Every billable time entry with a customer (its project's) and a rate has one live journal entry in
	// the Billable hours clearing account: a debit (the item Sales invoices, details in its memo) and an
	// equal credit, with the customer as the entry's entity and the shared tags customer, employee and
	// project. A change to the hours reverses that entry and posts a new one; hours no longer billable
	// lose it. Once the entry is tagged "billed" (Sales does that while an invoice bills it) the hours are
	// billed and locked here, "paid" on it marks them paid; taking the tag off undoes that. Nothing is
	// posted because of a tag.
	const orgOf = (req) => req.user.organization?.id ?? 1;
	/** Brings the clearing account up to date after a change (in this request's books, one job at a time). */
	async function clearingFor(req) {
		try {
			await serial(orgOf(req), () => postClearing(req.user));
		} catch (e) {
			ctx.log.warn("could not update the clearing account", { error: String(e?.message ?? e) });
		}
	}
	/** The same, for a change no request made (a project changed in Ledger): in the current organization's books. */
	async function clearingInBackground() {
		const org = await ctx.orgs.current().catch(() => null);
		await serial(org?.id ?? 1, () => postClearing()).catch((e) => ctx.log.warn("could not update the clearing account", { error: String(e?.message ?? e) }));
	}
	const tagSafely = (entryId, tag, opts, user) => (ctx.tags ? ctx.tags.set(entryId, tag, opts, user).catch((e) => tagWarn(`tag "${tag}" on`, entryId, e)) : null);
	/** Reverses a time entry's clearing transaction (if it still stands) and takes its tags off. */
	async function unclear(entryId, description, user) {
		if (entryId === null || entryId === undefined) return;
		await reverseEntryOf(entryId, description, user);
		// The tags this module put on it (customer, employee, project, the employee's name); others' stay.
		if (ctx.tags) for (const t of await ctx.tags.of(entryId).catch(() => [])) if (t.module_id === ctx.id) await ctx.tags.remove(entryId, t.tag).catch(() => {});
	}
	/**
	 * Deletes a time entry, its clearing transaction first: if the reversal fails nothing has changed,
	 * where deleting first left the billable item in the clearing account with no hours behind it.
	 * del() deletes the row if it is still open and returns what it deleted.
	 * → those rows; [] when the entry was billed, paid or changed meanwhile (it stays and its billable
	 * hours are posted again); null when its transaction was tagged "billed" a moment ago (nothing done).
	 */
	async function reverseThenDelete(id, clearingEntryId, description, user, del) {
		if (clearingEntryId !== null && ctx.tags && (await ctx.tags.of(clearingEntryId).catch(() => [])).some((x) => x.tag === "billed")) return null;
		await unclear(clearingEntryId, description, user);
		const rows = await del();
		if (rows.length === 0 && clearingEntryId !== null) await q(`UPDATE ${S}.time_entries SET clearing_status = 'pending' WHERE id = $1 AND clearing_entry_id = $2`, [id, clearingEntryId]);
		return rows;
	}
	/** The employee's name as a tag: Ledger's tags are lowercase words ("Ana Silva" → "ana-silva"). */
	const RESERVED_TAGS = new Set(["paid", "billed", "overdue", "customer", "vendor", "employee", "project"]);
	function nameTag(name) {
		let t = String(name).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
		if (!/^[a-z]/.test(t) || RESERVED_TAGS.has(t)) t = `employee-${t}`.replace(/-+$/, "");
		return t.slice(0, 40).replace(/-+$/, "");
	}

	/** Posts, replaces or reverses the clearing transactions of time entries marked pending (up to 500 at a time). */
	async function postClearing(user) {
		const n = { posted: 0, reversed: 0, failed: 0 };
		const { rows } = await q(
			`SELECT t.id, t.work_date, t.minutes, t.description, t.billable, t.clearing_entry_id, t.billing_id, t.billed_tag_entry_id, t.updated_at::text AS stamp,
				e.name AS employee_name, p.name AS project_name, p.customer_entity_id, ${RATE} AS rate, round(t.minutes * ${RATE} / 60.0)::bigint AS amount
			FROM ${S}.time_entries t JOIN ${S}.employees e ON e.id = t.employee_id LEFT JOIN ${S}.projects p ON p.id = t.project_id
			WHERE t.clearing_status IN ('pending', 'failed') ORDER BY t.id LIMIT 500`,
		);
		if (rows.length === 0) return n;
		const currency = currencyOf(await ctx.settings.get());
		const customers = new Map();
		let code = null;
		for (const t of rows) {
			let current = t.clearing_entry_id;
			// The entry it now has; "posted" only if nobody changed the hours meanwhile (else it goes round again).
			const done = (status, error = "") =>
				q(
					`UPDATE ${S}.time_entries SET clearing_entry_id = $3,
						clearing_status = CASE WHEN updated_at::text = $2 THEN $4 ELSE clearing_status END,
						clearing_error = CASE WHEN updated_at::text = $2 THEN $5 ELSE clearing_error END
					WHERE id = $1`,
					[t.id, t.stamp, current, status, String(error).slice(0, 500)],
				);
			try {
				// Billed (invoiced, or on a billing from before 0.12.0): its transaction stays as it is.
				if (t.billing_id !== null || t.billed_tag_entry_id !== null) {
					await done(current === null ? "none" : "posted");
					continue;
				}
				// Tagged "billed" a moment ago, before the tag reached the module: billed, left as it is.
				if (current !== null && ctx.tags && (await ctx.tags.of(current).catch(() => [])).some((x) => x.tag === "billed")) {
					await q(`UPDATE ${S}.time_entries SET billed_tag_entry_id = $2, clearing_status = 'posted', clearing_error = '', push_status = 'pending' WHERE id = $1`, [t.id, current]);
					continue;
				}
				const reason =
					!t.billable ? ""
					: t.customer_entity_id === null ? (t.project_name ? `the project ${t.project_name} has no customer` : "no project, so no customer")
					: t.rate <= 0n ? "no billing rate"
					: t.amount <= 0n ? "its amount rounds to 0.00"
					: null;
				let customer = null;
				if (reason === null) {
					const key = String(t.customer_entity_id);
					if (!customers.has(key)) customers.set(key, await ctx.entities.get(Number(t.customer_entity_id)).catch(() => null));
					customer = customers.get(key);
				}
				if (current !== null) {
					await unclear(current, `Reversal: billable hours of time entry ${t.id} (changed)`, user);
					current = null;
					n.reversed++;
				}
				if (reason !== null || !customer) {
					await done("none", reason ?? "its customer isn't in Ledger's entity list any more");
					continue;
				}
				code ??= await billableAccount(currency);
				const entry = await ctx.ledger.createJournalEntry(
					{
						entry_date: t.work_date,
						description: `Billable hours: ${customer.name} · ${t.employee_name} · ${t.work_date} (${hours(t.minutes)} h)`.slice(0, 500),
						reference: `HOURS-${t.id}`,
						entity_id: customer.id,
						lines: [
							// The debit is the billable item (an invoice line shows its memo); the credit offsets it in the
							// same account, so nothing is revenue until the hours are invoiced.
							{ account_code: code, debit_cents: t.amount, memo: itemMemo(t, t) },
							{ account_code: code, credit_cents: t.amount, memo: "Offset: revenue only once invoiced" },
						],
						links: [{ ref: `time:${t.id}`, label: `Hours ${t.work_date} · ${t.employee_name} · ${hours(t.minutes)} h`.slice(0, 200), href: `/apps/employees?time=${t.id}` }],
					},
					user,
				);
				current = entry.id;
				await done("posted");
				n.posted++;
				// Who it is with, who did it, and for what.
				await tagSafely(entry.id, "customer", { entity_id: Number(customer.id) }, user);
				await tagSafely(entry.id, "employee", { note: t.employee_name.slice(0, 200) }, user);
				await tagSafely(entry.id, nameTag(t.employee_name), { note: t.employee_name.slice(0, 200) }, user);
				if (t.project_name) await tagSafely(entry.id, "project", { note: t.project_name.slice(0, 200) }, user);
			} catch (e) {
				await done("failed", String(e?.message ?? e)).catch(() => {});
				n.failed++;
			}
		}
		// More than 500: the rest next time.
		if (rows.length === 500) {
			const again = await postClearing(user);
			for (const k of Object.keys(n)) n[k] += again[k];
		}
		return n;
	}

	// ---- billings: bill customers for billable hours (from before 0.12.0) -------------------
	// Each billed time entry posts its own journal entry in this module's Billable hours clearing
	// account: a debit (the item, details in its memo) and a credit of the same amount, with the
	// customer as the entry's entity. Nothing reaches revenue until the hours are invoiced. An invoicing
	// module picks the debits up as the customer's billable items (Sales: Settings → Sales → Accounts →
	// Billable costs). Each entry carries Ledger's shared tags "billed" and "customer" (Ledger ≥ 0.23.0,
	// see "shared tags" below).
	// The older mark, an entry link with ref "billed" (label "Billed"), is kept for now as well: Sales
	// on older versions still looks for that link. It can go once nothing reads it.
	const BILLED_TAG = { ref: "billed", label: "Billed" };
	// paid: what the shared tag "paid" on its journal entries says ("paid", "partly paid" or null); read-only here.
	const BILL = `id, customer_entity_id, customer_name, period_start, period_end, billing_date, currency, total_minutes, total_cents, status, journal_entry_id, created_by, created_at, reversed_by, reversed_at,
		CASE WHEN status <> 'posted' THEN NULL WHEN entry_paid THEN 'paid'
			ELSE (SELECT CASE WHEN count(*) FILTER (WHERE x.billing_paid) = 0 THEN NULL WHEN bool_and(x.billing_paid) THEN 'paid' ELSE 'partly paid' END
				FROM ${S}.time_entries x WHERE x.billing_id = billings.id) END AS paid`;

	// ---- shared tags (Ledger ≥ 0.23.0; on an older Ledger ctx.tags is missing and these do nothing) ----
	const tagWarn = (what, entryId, e) => ctx.log.warn(`could not ${what} journal entry ${entryId}`, { error: String(e?.message ?? e) });
	/** Tags a billing's journal entry "billed" and with its customer. → the entry's tags, or null when "billed" isn't on it. */
	async function tagBilled(entryId, customerId, billingId, user, quiet = false) {
		if (!ctx.tags) return null;
		let tags;
		try {
			tags = await ctx.tags.set(entryId, "billed", { note: `Employees billing ${billingId}` }, user);
		} catch (e) {
			if (!quiet) tagWarn("tag", entryId, e);
			return null; // tried again when the module next starts
		}
		// Who it is with. Refused when the entity is no longer a customer: the entry's own entity still says who.
		if (customerId !== null && customerId !== undefined) await ctx.tags.set(entryId, "customer", { entity_id: Number(customerId) }, user).catch((e) => quiet || tagWarn("tag the customer on", entryId, e));
		return tags;
	}
	/** Takes "billed" and the customer off an entry that is no longer a billing's. */
	async function untagBilled(entryId, customerId) {
		if (!ctx.tags) return;
		try {
			await ctx.tags.remove(entryId, "billed");
			if (customerId !== null && customerId !== undefined) await ctx.tags.remove(entryId, "customer", { entity_id: Number(customerId) });
		} catch (e) {
			tagWarn("untag", entryId, e);
		}
	}
	const isPaid = (tags) => tags.some((t) => t.tag === "paid");
	const billingHref = (id) => `/apps/employees?billing=${id}`;

	/** Frees time entries from their billing: they are billable again (and timesheet.io is told). */
	const unclaim = (ids) =>
		q(
			`UPDATE ${S}.time_entries SET billing_id = NULL, billed_rate_cents = NULL, billed_amount_cents = NULL, billing_journal_entry_id = NULL, billing_tagged = false, billing_paid = false,
				push_status = 'pending', push_error = '', updated_at = now()
			WHERE id = ANY($1::bigint[])`,
			[ids],
		);

	/** A billing's totals from the time entries still on it; one with none left is reversed. */
	const retotal = (billingId, who) =>
		q(
			`UPDATE ${S}.billings b SET
				total_minutes = CASE WHEN x.n > 0 THEN x.minutes ELSE b.total_minutes END,
				total_cents = CASE WHEN x.n > 0 THEN x.cents ELSE b.total_cents END,
				status = CASE WHEN x.n = 0 THEN 'reversed' ELSE b.status END,
				reversed_by = CASE WHEN x.n = 0 THEN COALESCE(b.reversed_by, $2) ELSE b.reversed_by END,
				reversed_at = CASE WHEN x.n = 0 THEN COALESCE(b.reversed_at, now()) ELSE b.reversed_at END
			FROM (SELECT count(*)::int AS n, COALESCE(sum(minutes), 0)::int AS minutes, COALESCE(sum(billed_amount_cents), 0)::bigint AS cents
				FROM ${S}.time_entries WHERE billing_id = $1) x
			WHERE b.id = $1`,
			[billingId, who],
		);

	// Changing the books is for bookkeepers and admins: a viewer's GET never settles (or reverses) anything.
	const canWrite = (req) => req.user.role === "admin" || req.user.role === "bookkeeper";

	/**
	 * A pay run whose posting the server didn't finish (it stopped half-way): what it put in the books
	 * is reversed and it is a draft again, to be posted once more.
	 * Not finished = claimed for posting over 2 minutes ago (posting_at; a run from before that column
	 * has none, so when it was made). When the draft was made says nothing: a run made yesterday may
	 * be posting right now, its cost entries in the books and its own entry, posted last, not yet.
	 */
	async function settlePayRuns(user) {
		const { rows } = await q(`SELECT id, posting_at::text AS claim FROM ${S}.pay_runs WHERE status = 'posting' AND COALESCE(posting_at, created_at) < now() - interval '2 minutes'`);
		for (const r of rows) {
			// Take the run over from that posting first (a new posting_at). If it is still running after all,
			// it finds the run is no longer its own, reverses what it posted and never marks the run posted;
			// nobody can post the run again while its entries are reversed here; and of two requests
			// settling at once, one does it.
			const mine = await q(`UPDATE ${S}.pay_runs SET posting_at = clock_timestamp() WHERE id = $1 AND status = 'posting' AND posting_at IS NOT DISTINCT FROM $2::timestamptz RETURNING posting_at::text AS claim`, [r.id, r.claim]);
			if (mine.rows.length === 0) continue;
			await undoPayRunEntries(r.id, user);
			await q(`UPDATE ${S}.pay_runs SET status = 'draft', posting_at = NULL WHERE id = $1 AND status = 'posting' AND posting_at = $2::timestamptz`, [r.id, mine.rows[0].claim]);
		}
	}

	/** A batch the server didn't finish: time entries whose journal entry exists keep it, the rest are billable again. */
	async function settleBillings() {
		const { rows } = await q(`SELECT id FROM ${S}.billings WHERE status = 'posting' AND created_at < now() - interval '2 minutes'`);
		for (const r of rows) {
			const lost = [];
			for (const t of (await q(`SELECT id FROM ${S}.time_entries WHERE billing_id = $1 AND billing_journal_entry_id IS NULL`, [r.id])).rows) {
				const linked = (await ctx.ledger.linkedEntries(`time:${t.id}`)).find((l) => !l.reversed);
				if (linked) await q(`UPDATE ${S}.time_entries SET billing_journal_entry_id = $2 WHERE id = $1`, [t.id, linked.entry_id]);
				else lost.push(t.id);
			}
			if (lost.length) await unclaim(lost);
			const { rows: left } = await q(`SELECT count(*)::int AS n FROM ${S}.time_entries WHERE billing_id = $1`, [r.id]);
			if (left[0].n === 0) await q(`DELETE FROM ${S}.billings WHERE id = $1 AND status = 'posting'`, [r.id]);
			else {
				await q(`UPDATE ${S}.billings SET status = 'posted' WHERE id = $1 AND status = 'posting'`, [r.id]);
				await retotal(r.id, "recovery");
			}
		}
	}

	ctx.route("GET", "/billings", async (req) => {
		if (canWrite(req)) await settleBillings();
		const { rows } = await q(`SELECT ${BILL} FROM ${S}.billings ORDER BY id DESC LIMIT 200`);
		return { data: rows };
	});

	ctx.route("GET", "/billings/:id", async (req) => {
		const id = paramId(req, "billing");
		const { rows } = await q(`SELECT ${BILL} FROM ${S}.billings WHERE id = $1`, [id]);
		if (rows.length === 0) throw new ctx.HttpError(404, "no such billing");
		const lines = await q(`SELECT ${TIME} WHERE t.billing_id = $1 ORDER BY t.work_date, t.id`, [id]);
		return { ...rows[0], lines: lines.rows };
	});

	/** Reverses a record's journal entry unless it already is (or a restore left none). */
	async function reverseEntryOf(entryId, description, user) {
		if (entryId === null) return;
		let entry;
		try {
			entry = await ctx.ledger.getJournalEntry(entryId);
		} catch {
			return; // the books have no such entry (restored from elsewhere): nothing to reverse
		}
		if (entry.reversed_by_id !== null) return;
		try {
			await ctx.ledger.reverseJournalEntry(entryId, { description }, user);
		} catch (e) {
			// Reversed by someone else in between (a posting given up on is undone from both sides): done.
			const now = await ctx.ledger.getJournalEntry(entryId).catch(() => null);
			if (!now || now.reversed_by_id === null) throw e;
		}
	}

	/** Reverses billed time entries' own journal entries and drops their tags (billed, customer) and Billed link; the time is billable again. */
	async function unbill(rows, user) {
		const billingIds = new Set();
		const done = [];
		const { rows: of } = await q(`SELECT id, customer_entity_id FROM ${S}.billings WHERE id = ANY($1::bigint[])`, [[...new Set(rows.map((r) => r.billing_id))]]);
		const customerOf = new Map(of.map((b) => [String(b.id), b.customer_entity_id]));
		for (const r of rows) {
			if (r.billing_journal_entry_id !== null) {
				await reverseEntryOf(r.billing_journal_entry_id, `Reversal: billable hours (time entry ${r.id})`, user);
				await ctx.ledger.unlinkJournalEntry(r.billing_journal_entry_id, BILLED_TAG.ref).catch(() => false);
				await untagBilled(r.billing_journal_entry_id, customerOf.get(String(r.billing_id)));
			}
			done.push(r.id);
			billingIds.add(String(r.billing_id));
		}
		if (done.length) await unclaim(done);
		for (const id of billingIds) await retotal(id, user.username);
		return done.length;
	}

	ctx.route("DELETE", "/billings/:id", async (req) => {
		const id = paramId(req, "billing");
		if (!req.user.root) throw new ctx.HttpError(403, "Only root mode deletes a billing. Reverse it instead.");
		const { rows } = await q(`SELECT status, customer_name FROM ${S}.billings WHERE id = $1`, [id]);
		if (rows.length === 0) throw new ctx.HttpError(404, "no such billing");
		for (const t of (await q(`SELECT id FROM ${S}.time_entries WHERE billing_id = $1`, [id])).rows)
			await ctx.root.update(req, "time_entries", t.id, { billing_id: null, billed_rate_cents: null, billed_amount_cents: null, billing_journal_entry_id: null, billing_tagged: false, billing_paid: false });
		return ctx.root.remove(req, "billings", id, `Employees: deleted ${rows[0].status} billing ${id} · ${rows[0].customer_name}`);
	});

	ctx.route("POST", "/billings/:id/reverse", async (req) => {
		const id = paramId(req, "billing");
		const { rows } = await q(`SELECT ${BILL} FROM ${S}.billings WHERE id = $1`, [id]);
		if (rows.length === 0) throw new ctx.HttpError(404, "no such billing");
		if (rows[0].status !== "posted") throw new ctx.HttpError(409, `This billing is ${rows[0].status}, not posted.`);
		// A billing from before 0.4.0 has one journal entry for all its time.
		await reverseEntryOf(rows[0].journal_entry_id, `Reversal: billed hours ${id} · ${rows[0].customer_name}`, req.user);
		if (rows[0].journal_entry_id !== null) {
			await ctx.ledger.unlinkJournalEntry(rows[0].journal_entry_id, BILLED_TAG.ref).catch(() => false);
			await untagBilled(rows[0].journal_entry_id, rows[0].customer_entity_id);
		}
		const { rows: entries } = await q(`SELECT id, billing_id, billing_journal_entry_id FROM ${S}.time_entries WHERE billing_id = $1`, [id]);
		await unbill(entries, req.user);
		await q(`UPDATE ${S}.billings SET status = 'reversed', entry_tagged = false, entry_paid = false, reversed_by = COALESCE(reversed_by, $2), reversed_at = COALESCE(reversed_at, now()) WHERE id = $1`, [id, req.user.username]);
		pushSoon(req);
		return { id: rows[0].id, status: "reversed" };
	});

	// ---- pay runs -------------------------------------------------------------
	const RUN = `r.id, r.period_start, r.period_end, r.pay_date, r.currency, r.status, r.paid_from_account, r.journal_entry_id, r.created_by, r.created_at, r.posted_by, r.posted_at, r.reversed_by, r.reversed_at`;
	const RUN_TOTALS = `(SELECT count(*)::int FROM ${S}.pay_run_lines l WHERE l.pay_run_id = r.id) AS employees,
		(SELECT COALESCE(sum(l.gross_cents), 0)::bigint FROM ${S}.pay_run_lines l WHERE l.pay_run_id = r.id) AS gross_cents,
		(SELECT COALESCE(sum(l.deductions_cents), 0)::bigint FROM ${S}.pay_run_lines l WHERE l.pay_run_id = r.id) AS deductions_cents,
		(SELECT COALESCE(sum(l.employer_cost_cents), 0)::bigint FROM ${S}.pay_run_lines l WHERE l.pay_run_id = r.id) AS employer_cost_cents,
		(SELECT COALESCE(sum(l.gross_cents - l.deductions_cents), 0)::bigint FROM ${S}.pay_run_lines l WHERE l.pay_run_id = r.id) AS net_cents`;
	const releaseRun = (id) => q(`UPDATE ${S}.time_entries SET pay_run_id = NULL, push_status = 'pending', push_error = '', updated_at = now() WHERE pay_run_id = $1`, [id]);

	async function getRun(id) {
		const { rows } = await q(`SELECT ${RUN}, ${RUN_TOTALS} FROM ${S}.pay_runs r WHERE r.id = $1`, [id]);
		if (rows.length === 0) throw new ctx.HttpError(404, "no such pay run");
		const lines = await q(
			`SELECT id, employee_id, employee_name, pay_type, minutes, rate_cents, gross_cents, deductions_cents, employer_cost_cents, gross_cents - deductions_cents AS net_cents
			FROM ${S}.pay_run_lines WHERE pay_run_id = $1 ORDER BY lower(employee_name)`,
			[id],
		);
		const run = { ...rows[0], lines: lines.rows };
		// Its bills (one per employee, for net pay) and what is left to pay on them, as Ledger has them.
		run.bills = run.status === "draft" ? [] : (await runBills(id)).map(billView);
		run.left_cents = run.bills.filter((b) => b.status !== "void").reduce((a, b) => a + BigInt(b.left_cents), 0n);
		return run;
	}

	// ---- a pay run's bills (Ledger 0.39.0) ---------------------------------------
	// Posting a pay run enters a bill in Ledger for each employee's net pay (the employee is the
	// vendor; the bill's line clears the Wages payable clearing account). They are paid from Ledger's
	// Bills page, or all at once with "Pay" in the pay run. Their number is PAYRUN-<id>.
	const billNumber = (id) => `PAYRUN-${id}`;
	const billView = (b) => ({ id: b.id, vendor: b.vendor, number: b.number, bill_date: b.bill_date, due_date: b.due_date, total_cents: b.total_cents, paid_cents: b.paid_cents, left_cents: b.left_cents, status: b.status, overdue: b.overdue, entry_id: b.entry_id, href: b.href });
	/** Every bill this module entered for pay runs, by number (one look at Ledger's bills). */
	async function billsByNumber() {
		const out = new Map();
		if (!ctx.bills) return out;
		for (const b of await ctx.bills.list({ q: "PAYRUN-", limit: 1000 }))
			if (b.module_id === ctx.id && /^PAYRUN-\d+$/.test(b.number ?? "")) out.set(b.number, [...(out.get(b.number) ?? []), b]);
		return out;
	}
	/** The bills of one pay run (void ones too), whatever happened to them in Ledger since. */
	async function runBills(id) {
		if (!ctx.bills) return [];
		const number = billNumber(id);
		return (await ctx.bills.list({ q: number, limit: 1000 })).filter((b) => b.module_id === ctx.id && b.number === number);
	}
	/** Voids a pay run's bills that aren't void yet. A bill with payments counting is refused (409) by Ledger. */
	async function voidRunBills(id, reason, user, only = null) {
		for (const b of await runBills(id)) {
			if (b.status === "void" || (only && !only.includes(b.id))) continue;
			try {
				await ctx.bills.void(b.id, { reason }, user);
			} catch (e) {
				const now = await ctx.bills.get(b.id).catch(() => null);
				if (!now || now.status !== "void") throw e; // voided by someone else in between: done
			}
		}
	}
	/** The employee's entry in Ledger's entity list, as a vendor (made, or given the role, when needed). */
	async function employeeVendor(employeeId, name) {
		const { rows } = await q(`SELECT vendor_entity_id FROM ${S}.employees WHERE id = $1`, [employeeId]);
		const known = rows[0]?.vendor_entity_id ?? null;
		if (known !== null) {
			const e = await ctx.entities.get(Number(known)).catch(() => null);
			if (e && e.is_vendor && e.is_active) return e.id;
			if (e && !e.is_active) throw bad(`${e.name} is inactive in Ledger's customers and vendors: make them active to pay them.`);
		}
		const e = await ctx.entities.ensure(name, "vendor");
		if (!e.is_active) throw bad(`${e.name} is inactive in Ledger's customers and vendors: make them active to pay them.`);
		await q(`UPDATE ${S}.employees SET vendor_entity_id = $2 WHERE id = $1`, [employeeId, e.id]);
		return e.id;
	}
	/**
	 * Pays what is left on a pay run's open bills from a bank or card account, each in full, and
	 * remembers the payments (so reversing the run reverses them). → the bills paid.
	 */
	async function payRunBills(id, accountCode, date, user, only = null) {
		const paid = [];
		for (const b of await runBills(id)) {
			if (b.status === "void" || BigInt(b.left_cents) <= 0n || (only && !only.includes(b.id))) continue;
			const before = new Set((await ctx.bills.get(b.id)).payments.map((p) => p.entry_id));
			const after = await ctx.bills.pay(b.id, { account_code: accountCode, entry_date: date, amount_cents: b.left_cents, reference: billNumber(id), description: `Net pay · ${b.vendor?.name ?? ""} · pay run ${id}`.slice(0, 500) }, user);
			const p = after.payments.find((x) => !before.has(x.entry_id));
			if (p) await q(`INSERT INTO ${S}.pay_run_payments (pay_run_id, bill_id, payment_entry_id, amount_cents, paid_by) VALUES ($1, $2, $3, $4, $5)`, [id, b.id, p.entry_id, b.left_cents, user?.username ?? ""]);
			paid.push(b.id);
		}
		return paid;
	}

	ctx.route("GET", "/pay-runs", async (req) => {
		if (canWrite(req)) await settlePayRuns(req.user);
		const { rows } = await q(`SELECT ${RUN}, ${RUN_TOTALS} FROM ${S}.pay_runs r ORDER BY r.id DESC LIMIT 200`);
		const bills = await billsByNumber().catch(() => new Map());
		for (const r of rows) {
			const mine = (bills.get(billNumber(r.id)) ?? []).filter((b) => b.status !== "void");
			r.bills = mine.length;
			r.left_cents = mine.reduce((a, b) => a + BigInt(b.left_cents), 0n);
		}
		return { data: rows };
	});

	ctx.route("GET", "/pay-runs/:id", async (req) => {
		const run = await getRun(paramId(req, "pay run"));
		// What it costs per project and customer (how its entries are, or will be, split and tagged). A
		// reversed run has let go of its hours, so the split can't be worked out again: its entries say it.
		const costs = (run.status === "reversed" ? [] : await costGroups(run.id)).map((g) => ({ project_id: g.project?.id ?? null, project_name: g.project?.name ?? null, customer_entity_id: g.project?.customer_entity_id ?? null, gross_cents: g.gross, employer_cost_cents: g.employer }));
		return { ...run, costs };
	});

	const wagesAccount = async (currency) =>
		(
			await ctx.ledger.clearingAccount({
				key: "wages",
				name: "Wages payable",
				currency,
				type: "liability",
				description: "Made by the Employees module. A pay run books its wages and employer cost here per project (tagged with the customer and project), then clears it to payroll liabilities and the account pay comes from, so it returns to zero.",
			})
		).code;

	/** Reverses the cost entries of a pay run (one per project) that still stand. */
	async function reverseCosts(id, description, user) {
		for (const l of await ctx.ledger.linkedEntries(`payrun-cost:${id}`)) if (!l.reversed) await reverseEntryOf(l.entry_id, description, user);
	}
	/** Reverses everything a posting that wasn't finished left in the books for a pay run: its own entry (if it got that far) and its cost entries. */
	async function undoPayRunEntries(id, user) {
		const description = `Reversal: pay run ${id} (not posted)`;
		await voidRunBills(id, "pay run not posted", user);
		for (const l of await ctx.ledger.linkedEntries(`payrun:${id}`)) if (!l.reversed) await reverseEntryOf(l.entry_id, description, user);
		await reverseCosts(id, description, user);
	}

	/**
	 * A pay run's gross pay and employer cost per project: each hourly line split by the hours on the run
	 * (to the cent; the last share takes the rounding), salaries and hours without a project in one group.
	 * → [{ project: { id, name, customer_entity_id } | null, gross, employer }] (bigint cents).
	 */
	async function costGroups(id) {
		const { rows } = await q(
			`SELECT l.id, l.gross_cents, l.employer_cost_cents, t.project_id, COALESCE(sum(t.minutes), 0)::bigint AS minutes
			FROM ${S}.pay_run_lines l LEFT JOIN ${S}.time_entries t ON t.pay_run_id = l.pay_run_id AND t.employee_id = l.employee_id
			WHERE l.pay_run_id = $1 GROUP BY l.id, l.gross_cents, l.employer_cost_cents, t.project_id ORDER BY l.id, t.project_id NULLS FIRST`,
			[id],
		);
		const byLine = new Map();
		for (const r of rows) byLine.set(String(r.id), [...(byLine.get(String(r.id)) ?? []), r]);
		const groups = new Map();
		const add = (key, gross, employer) => {
			const g = groups.get(key) ?? { gross: 0n, employer: 0n };
			g.gross += gross;
			g.employer += employer;
			groups.set(key, g);
		};
		for (const parts of byLine.values()) {
			const gross = BigInt(parts[0].gross_cents);
			const employer = BigInt(parts[0].employer_cost_cents);
			const total = parts.reduce((a, x) => a + BigInt(x.minutes), 0n);
			if (total === 0n) {
				add("", gross, employer);
				continue;
			}
			let g = 0n;
			let er = 0n;
			parts.forEach((x, i) => {
				const last = i === parts.length - 1;
				const pg = last ? gross - g : (gross * BigInt(x.minutes)) / total;
				const pe = last ? employer - er : (employer * BigInt(x.minutes)) / total;
				g += pg;
				er += pe;
				add(x.project_id === null ? "" : String(x.project_id), pg, pe);
			});
		}
		const ids = [...groups.keys()].filter(Boolean);
		const projects = new Map((await q(`SELECT id, name, customer_entity_id FROM ${S}.projects WHERE id = ANY($1::bigint[])`, [ids])).rows.map((p) => [String(p.id), p]));
		return [...groups]
			.filter(([, g]) => g.gross + g.employer > 0n)
			.map(([k, g]) => ({ ...g, project: k ? (projects.get(k) ?? null) : null }))
			.sort((a, b) => (a.project?.name ?? "\uffff").localeCompare(b.project?.name ?? "\uffff"));
	}

	ctx.route("POST", "/pay-runs", async (req) => {
		const b = body(req);
		const from = reqDate(b.period_start, "from");
		const to = reqDate(b.period_end, "to");
		if (to < from) throw bad("the period ends before it starts");
		const payDate = b.pay_date === undefined ? today() : reqDate(b.pay_date, "pay date");
		const currency = currencyOf(await ctx.settings.get());
		// Only these employees when given (the ones the user ticked); otherwise everyone.
		let only = null;
		if (b.employee_ids !== undefined && b.employee_ids !== null) {
			if (!Array.isArray(b.employee_ids) || b.employee_ids.length === 0 || b.employee_ids.length > 5000) throw bad("Choose at least one employee for the pay run.");
			only = [...new Set(b.employee_ids.map((v) => {
				const n = typeof v === "string" && /^\d{1,15}$/.test(v) ? Number(v) : v;
				if (!Number.isSafeInteger(n) || n < 1) throw bad("employee_ids must be employee ids");
				return n;
			}))];
			const found = await q(`SELECT count(*)::int AS n FROM ${S}.employees WHERE id = ANY($1::bigint[])`, [only]);
			if (found.rows[0].n !== only.length) throw bad("One of the chosen employees doesn't exist.");
		}
		// One statement: the run, the hourly time it pays (claimed so no other run takes it) and a line per employee.
		const { rows } = await q(
			`WITH run AS (
				INSERT INTO ${S}.pay_runs (period_start, period_end, pay_date, currency, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id
			), claimed AS (
				UPDATE ${S}.time_entries t SET pay_run_id = (SELECT id FROM run), updated_at = now()
				FROM ${S}.employees e
				WHERE e.id = t.employee_id AND e.pay_type = 'hourly' AND t.pay_run_id IS NULL AND t.work_date BETWEEN $1 AND $2
					AND ($6::bigint[] IS NULL OR e.id = ANY($6::bigint[]))
				RETURNING t.employee_id, t.minutes
			), worked AS (
				SELECT employee_id, sum(minutes)::int AS minutes FROM claimed GROUP BY employee_id
			), lines AS (
				INSERT INTO ${S}.pay_run_lines (pay_run_id, employee_id, employee_name, pay_type, minutes, rate_cents, gross_cents, deductions_cents, employer_cost_cents)
				SELECT (SELECT id FROM run), e.id, e.name, e.pay_type, COALESCE(w.minutes, 0), e.pay_rate_cents, g.gross,
					round(g.gross * e.withholding_percent / 100)::bigint, round(g.gross * e.employer_cost_percent / 100)::bigint
				FROM ${S}.employees e
				LEFT JOIN worked w ON w.employee_id = e.id
				CROSS JOIN LATERAL (SELECT CASE WHEN e.pay_type = 'salary' THEN e.pay_rate_cents ELSE round(COALESCE(w.minutes, 0) * e.pay_rate_cents / 60.0)::bigint END AS gross) g
				WHERE ((e.pay_type = 'salary' AND e.is_active AND e.pay_rate_cents > 0) OR w.minutes > 0)
					AND ($6::bigint[] IS NULL OR e.id = ANY($6::bigint[]))
				RETURNING 1
			)
			SELECT (SELECT id FROM run) AS id, (SELECT count(*)::int FROM lines) AS lines`,
			[from, to, payDate, currency, req.user.username, only],
		);
		if (rows[0].lines === 0) {
			await q(`DELETE FROM ${S}.pay_runs WHERE id = $1`, [rows[0].id]);
			throw bad(only
				? `Nothing to pay from ${from} to ${to} for the chosen ${only.length === 1 ? "employee" : "employees"}: no unpaid hours, and no active salaried employee among them.`
				: `Nothing to pay from ${from} to ${to}: no unpaid hours for hourly employees and no salaried employees.`);
		}
		return ctx.response(201, await getRun(rows[0].id));
	});

	ctx.route("PATCH", "/pay-runs/:id/lines/:line", async (req) => {
		const id = paramId(req, "pay run");
		if (!ID.test(req.params.line)) throw new ctx.HttpError(404, "no such line");
		const b = body(req);
		const f = {};
		for (const [k, name] of [
			["gross_cents", "gross pay"],
			["deductions_cents", "deductions"],
			["employer_cost_cents", "employer cost"],
		])
			if (b[k] !== undefined) f[k] = cents(b[k], name);
		const keys = Object.keys(f);
		if (keys.length === 0) throw bad("nothing to change");
		if (req.user.root) {
			const { rows } = await q(`SELECT gross_cents, deductions_cents FROM ${S}.pay_run_lines WHERE id = $1 AND pay_run_id = $2`, [req.params.line, id]);
			if (rows.length === 0) throw new ctx.HttpError(404, "no such line");
			const gross = f.gross_cents ?? Number(rows[0].gross_cents);
			if ((f.deductions_cents ?? Number(rows[0].deductions_cents)) > gross) throw bad("Deductions can't be more than gross pay.");
			await ctx.root.update(req, "pay_run_lines", req.params.line, f, `Employees: changed a line of pay run ${id} (${keys.join(", ")})`);
			return getRun(id);
		}
		try {
			const { rowCount } = await q(
				`UPDATE ${S}.pay_run_lines l SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(", ")}
				FROM ${S}.pay_runs r WHERE l.id = $2 AND l.pay_run_id = $1 AND r.id = l.pay_run_id AND r.status = 'draft'`,
				[id, req.params.line, ...keys.map((k) => f[k])],
			);
			if (rowCount === 0) throw new ctx.HttpError(409, "Only lines of a draft pay run can be changed.");
		} catch (e) {
			if (e?.code === "23514") throw bad("Deductions can't be more than gross pay.");
			throw e;
		}
		return getRun(id);
	});

	ctx.route("DELETE", "/pay-runs/:id", async (req) => {
		const id = paramId(req, "pay run");
		if (req.user.root) {
			// Root: any pay run, posted too. Its lines first (a cascade wouldn't be kept), then its hours go back to unpaid; its journal entry stays.
			const { rows } = await q(`SELECT status, period_start, period_end FROM ${S}.pay_runs WHERE id = $1`, [id]);
			if (rows.length === 0) throw new ctx.HttpError(404, "no such pay run");
			for (const l of (await q(`SELECT id FROM ${S}.pay_run_lines WHERE pay_run_id = $1`, [id])).rows) await ctx.root.remove(req, "pay_run_lines", l.id);
			for (const t of (await q(`SELECT id FROM ${S}.time_entries WHERE pay_run_id = $1`, [id])).rows) await ctx.root.update(req, "time_entries", t.id, { pay_run_id: null });
			return ctx.root.remove(req, "pay_runs", id, `Employees: deleted ${rows[0].status} pay run ${id} (${rows[0].period_start} to ${rows[0].period_end})`);
		}
		// Lines go with the run and its time entries become unpaid again (foreign keys).
		const { rowCount } = await q(`DELETE FROM ${S}.pay_runs WHERE id = $1 AND status = 'draft'`, [id]);
		if (rowCount === 0) throw new ctx.HttpError(409, "Only a draft pay run can be deleted. Reverse a posted one.");
	});

	ctx.route("POST", "/pay-runs/:id/post", async (req) => {
		const id = paramId(req, "pay run");
		const b = body(req);
		const run = await getRun(id);
		if (run.status !== "draft") throw new ctx.HttpError(409, `This pay run is ${run.status}, not a draft.`);
		if (!ctx.bills) throw new ctx.HttpError(409, "Posting a pay run enters bills for net pay, which needs Ledger 0.39.0 or later: update Ledger.");
		const settings = await ctx.settings.get();
		// Paying at once is optional: the bills can be paid later, from Ledger's Bills page or the pay run.
		const paidFrom = b.paid_from_account === undefined || b.paid_from_account === null || b.paid_from_account === "" ? null : account(b.paid_from_account, "account the pay comes from");
		const wanted = { wages_expense_account: "wages expense account" };
		const withheld = run.deductions_cents + run.employer_cost_cents;
		if (withheld > 0n) wanted.payroll_liabilities_account = "payroll liabilities account";
		if (run.employer_cost_cents > 0n) wanted.employer_cost_account = "employer payroll cost account";
		const acc = await pickAccounts(b, settings, wanted);
		if (run.gross_cents <= 0n) throw bad("This pay run has no pay on it.");

		// The claim: posting_at is when this posting began and says the run is this posting's (see settlePayRuns).
		const claimed = await q(`UPDATE ${S}.pay_runs SET status = 'posting', posting_at = clock_timestamp() WHERE id = $1 AND status = 'draft' RETURNING posting_at::text AS claim`, [id]);
		if (claimed.rows.length === 0) throw new ctx.HttpError(409, "Someone else is posting this pay run.");
		const claim = claimed.rows[0].claim;
		// The costs, one entry per project (tagged with its customer and the project), go to the Wages payable
		// clearing account; the pay run's own entry clears what was withheld to payroll liabilities, and a bill
		// for each employee's net pay (the employee is the vendor) clears the rest.
		const posted = [];
		const bills = [];
		let entry = null;
		/** Reverses what this posting put in the books; one that can't be reversed is logged, the rest still are. */
		const undoPosting = async (ids) => {
			if (bills.length)
				await voidRunBills(id, "pay run not posted", req.user, bills).catch((e) => ctx.log.error("could not void a bill of a pay run that wasn't posted", { pay_run: String(id), error: String(e?.message ?? e) }));
			for (const p of ids)
				await reverseEntryOf(p, `Reversal: pay run ${id} (not posted)`, req.user).catch((e) => ctx.log.error("could not reverse an entry of a pay run that wasn't posted", { pay_run: String(id), entry: String(p), error: String(e?.message ?? e) }));
		};
		try {
			// Entries an earlier posting left standing (it was given up on and the server stopped before it undid them).
			await undoPayRunEntries(id, req.user);
			const wages = await wagesAccount(run.currency);
			for (const g of await costGroups(id)) {
				const what = g.project ? g.project.name : "no project";
				const lines = [];
				if (g.gross > 0n) lines.push({ account_code: acc.wages_expense_account, debit_cents: g.gross, memo: `Gross pay · ${what}`.slice(0, 500) });
				if (g.employer > 0n) lines.push({ account_code: acc.employer_cost_account, debit_cents: g.employer, memo: `Employer's share · ${what}`.slice(0, 500) });
				lines.push({ account_code: wages, credit_cents: g.gross + g.employer, memo: `Pay run ${id}` });
				const customerId = g.project?.customer_entity_id ?? null;
				const cost = await ctx.ledger.createJournalEntry(
					{
						entry_date: run.pay_date,
						description: `Payroll ${run.period_start} to ${run.period_end} · ${what}`.slice(0, 500),
						reference: `PAYRUN-${id}`,
						...(customerId !== null ? { entity_id: Number(customerId) } : {}),
						lines,
						links: [{ ref: `payrun-cost:${id}`, label: `Pay run ${id} · ${what}`.slice(0, 200), href: `/apps/employees?payrun=${id}` }],
					},
					req.user,
				);
				posted.push(cost.id);
				if (customerId !== null) await tagSafely(cost.id, "customer", { entity_id: Number(customerId) }, req.user);
				if (g.project) await tagSafely(cost.id, "project", { note: g.project.name.slice(0, 200) }, req.user);
			}
			if (withheld > 0n)
				entry = await ctx.ledger.createJournalEntry(
					{
						entry_date: run.pay_date,
						description: `Payroll ${run.period_start} to ${run.period_end} (${run.employees} ${run.employees === 1 ? "employee" : "employees"}): withheld and employer's share`,
						reference: `PAYRUN-${id}`,
						lines: [
							{ account_code: wages, debit_cents: withheld, memo: "Withheld from pay and employer's share" },
							{ account_code: acc.payroll_liabilities_account, credit_cents: withheld, memo: "Withheld from pay and employer's share, to remit" },
						],
						links: [{ ref: `payrun:${id}`, label: `Pay run ${id} · ${run.period_start} to ${run.period_end}`, href: `/apps/employees?payrun=${id}` }],
					},
					req.user,
				);
			for (const l of run.lines) {
				if (BigInt(l.net_cents) <= 0n) continue;
				const vendor = await employeeVendor(l.employee_id, l.employee_name);
				const bill = await ctx.bills.create(
					{
						entity_id: vendor,
						bill_date: run.pay_date,
						due_date: run.pay_date,
						number: billNumber(id),
						currency: run.currency,
						description: `Net pay ${run.period_start} to ${run.period_end} · ${l.employee_name}`.slice(0, 500),
						memo: `Pay run ${id} in Employees`,
						lines: [{ account_code: wages, amount_cents: l.net_cents, memo: `Net pay · ${l.employee_name}`.slice(0, 500) }],
					},
					req.user,
				);
				bills.push(bill.id);
			}
		} catch (e) {
			await undoPosting(posted);
			await q(`UPDATE ${S}.pay_runs SET status = 'draft', posting_at = NULL WHERE id = $1 AND status = 'posting' AND posting_at = $2::timestamptz`, [id, claim]);
			throw e;
		}
		// Posted only if the run is still this posting's. If it was taken for unfinished meanwhile, its
		// entries were reversed and it may be a draft or posting again: marking it posted now would leave
		// a posted run with reversed wage costs.
		const done = await q(
			`UPDATE ${S}.pay_runs SET status = 'posted', journal_entry_id = $2, paid_from_account = $3, posted_by = $4, posted_at = now()
			WHERE id = $1 AND status = 'posting' AND posting_at = $5::timestamptz`,
			[id, entry?.id ?? null, paidFrom, req.user.username, claim],
		);
		if (done.rowCount === 0) {
			await undoPosting(entry ? [...posted, entry.id] : posted);
			throw new ctx.HttpError(409, "Posting this pay run took too long and was given up on: nothing of it is left in the books. Post it again.");
		}
		if (entry) await linkRunEntries(id, entry.id, posted, req.user);
		else await q(`UPDATE ${S}.pay_runs SET entries_linked = true WHERE id = $1`, [id]);
		// Its hours are now paid: say so in timesheet.io.
		await q(`UPDATE ${S}.time_entries SET push_status = 'pending', push_error = '', updated_at = now() WHERE pay_run_id = $1`, [id]);
		pushSoon(req);
		// Paid at once when an account was chosen. The pay run is posted either way: a payment that fails
		// is said, and the bills can be paid again from the pay run or Ledger's Bills page.
		let payError = null;
		if (paidFrom !== null) {
			try {
				await payRunBills(id, paidFrom, run.pay_date, req.user);
			} catch (e) {
				payError = `Posted, but the bills couldn't be paid: ${String(e?.message ?? e)}`;
			}
		}
		const out = await getRun(id);
		return payError ? { ...out, pay_error: payError } : out;
	});

	ctx.route("POST", "/pay-runs/:id/pay", async (req) => {
		const id = paramId(req, "pay run");
		const b = body(req);
		const run = await getRun(id);
		if (run.status !== "posted") throw new ctx.HttpError(409, `This pay run is ${run.status}, not posted.`);
		const from = account(b.account_code, "account the pay comes from");
		const date = b.entry_date === undefined ? run.pay_date : reqDate(b.entry_date, "payment date");
		let only = null;
		if (b.bill_ids !== undefined) {
			if (!Array.isArray(b.bill_ids) || b.bill_ids.length === 0) throw bad("bill_ids must list the bills to pay");
			only = b.bill_ids.map((v) => Number(idOf(v, "bill_ids")));
			const mine = new Set(run.bills.map((x) => x.id));
			if (!only.every((x) => mine.has(x))) throw bad("One of the bills isn't this pay run's.");
		}
		if (!run.bills.some((x) => x.status !== "void" && BigInt(x.left_cents) > 0n && (!only || only.includes(x.id)))) throw new ctx.HttpError(409, "Nothing is left to pay on this pay run's bills.");
		await payRunBills(id, from, date, req.user, only);
		if (!run.paid_from_account) await q(`UPDATE ${S}.pay_runs SET paid_from_account = $2 WHERE id = $1 AND paid_from_account IS NULL`, [id, from]);
		return getRun(id);
	});

	/**
	 * Links a posted pay run's entry to its wage-cost entries (Ledger 0.28.0), so opening one in
	 * Ledger shows the others. Nothing on an older Ledger; a failure never undoes the posting, and
	 * the run is tried again at the next start.
	 */
	async function linkRunEntries(id, entryId, costIds, user) {
		if (typeof ctx.ledger.relateEntries !== "function") return;
		try {
			for (const cost of costIds) await ctx.ledger.relateEntries(entryId, cost, { note: `Wage costs of pay run ${id}` }, user);
			await q(`UPDATE ${S}.pay_runs SET entries_linked = true WHERE id = $1`, [id]);
		} catch (e) {
			ctx.log.warn("could not link a pay run's journal entries to each other", { pay_run: String(id), error: String(e?.message ?? e) });
		}
	}

	ctx.route("POST", "/pay-runs/:id/reverse", async (req) => {
		const id = paramId(req, "pay run");
		const run = await getRun(id);
		if (run.status !== "posted") throw new ctx.HttpError(409, `This pay run is ${run.status}, not posted.`);
		// Its bills are voided. Payments made from here are reversed first; one made elsewhere (Ledger's
		// Bills page, a bank match) has to be taken off there first: nothing is changed until it is.
		const ours = new Set((await q(`SELECT payment_entry_id FROM ${S}.pay_run_payments WHERE pay_run_id = $1`, [id])).rows.map((r) => String(r.payment_entry_id)));
		const toReverse = [];
		for (const bill of run.bills) {
			if (bill.status === "void" || BigInt(bill.paid_cents) === 0n) continue;
			for (const p of (await ctx.bills.get(bill.id)).payments.filter((x) => x.counted)) {
				if (!ours.has(String(p.entry_id)))
					throw new ctx.HttpError(409, `${bill.vendor?.name ?? "A"}'s bill has a payment made in Ledger (entry ${p.entry_id}, ${p.entry_date}). Take it off the bill or reverse it there, then reverse the pay run.`);
				toReverse.push(p.entry_id);
			}
		}
		for (const p of toReverse) await reverseEntryOf(p, `Reversal: net pay of pay run ${id}`, req.user);
		await voidRunBills(id, `pay run ${id} reversed`, req.user);
		await reverseEntryOf(run.journal_entry_id, `Reversal: pay run ${id}`, req.user);
		await reverseCosts(id, `Reversal: pay run ${id}`, req.user);
		await q(`UPDATE ${S}.pay_runs SET status = 'reversed', reversed_by = $2, reversed_at = now() WHERE id = $1`, [id, req.user.username]);
		await releaseRun(id);
		pushSoon(req);
		return getRun(id);
	});

	// ---- timesheet.io ---------------------------------------------------------
	const asHttp = (e) => (e instanceof TimesheetError ? new ctx.HttpError(e.status, e.message) : e);

	// One timesheet.io job at a time per organization (this process): a sync or a push waits for the one before it.
	const chains = new Map();
	const queuedPush = new Set();
	function serial(orgId, fn) {
		const run = (chains.get(orgId) ?? Promise.resolve()).then(fn);
		chains.set(
			orgId,
			run.catch(() => {}),
		);
		return run;
	}
	/** Sends Ledger's changes to timesheet.io after the request answers (one queued push per organization). */
	function pushSoon(req) {
		pushSoonIn(req.user.organization?.id ?? 1);
	}
	/** The same for an organization by id (tag changes and startup have no request). */
	function pushSoonIn(orgId) {
		if (queuedPush.has(orgId)) return;
		queuedPush.add(orgId);
		serial(orgId, async () => {
			queuedPush.delete(orgId);
			const s = await ctx.settings.get();
			if (s.timesheet_api_key) await push(s);
		}).catch((e) => ctx.log.warn("sending to timesheet.io failed", { error: String(e?.message ?? e) }));
	}

	async function lastSync() {
		const { rows } = await q(`SELECT id, started_at, finished_at, started_by, succeeded, summary FROM ${S}.timesheet_syncs ORDER BY id DESC LIMIT 1`);
		return rows[0] ?? null;
	}

	/** Start and end to send: the task's own when Ledger didn't change its day or length, else rebuilt from Ledger's. */
	function timesFor(row, timeZone) {
		const breaks = row.timesheet_break_seconds ?? 0;
		if (row.timesheet_start && row.timesheet_end && row.timesheet_start.slice(0, 10) === row.work_date && Math.round((spanSeconds(row.timesheet_start, row.timesheet_end) - breaks) / 60) === row.minutes)
			return { start: row.timesheet_start, end: row.timesheet_end, breaks };
		// Keep the time of day and offset timesheet.io had; a new entry starts at 9:00 in the chosen time zone.
		const start = row.timesheet_start ? `${row.work_date}${row.timesheet_start.slice(10)}` : `${row.work_date}T09:00:00${zoneOffset(timeZone, row.work_date)}`;
		return { start, end: addSeconds(start, row.minutes * 60 + breaks), breaks };
	}

	/**
	 * Sends Ledger's changes to timesheet.io (Ledger wins): new and changed time entries, billed and
	 * paid state, and deletions. Each entry records how it went; nothing here throws for one entry.
	 */
	async function push(settings) {
		const key = checkKey(settings.timesheet_api_key);
		const timeZone = typeof settings.timesheet_time_zone === "string" && settings.timesheet_time_zone.trim() ? settings.timesheet_time_zone.trim() : "UTC";
		try {
			zoneOffset(timeZone, today());
		} catch {
			throw new TimesheetError(409, `The time zone "${timeZone}" under Settings → Employees → timesheet.io isn't one timesheet.io times can use (try e.g. America/Toronto).`);
		}
		const n = { sent: 0, failed: 0, ledger_only: 0, deleted: 0 };

		for (const d of (await q(`SELECT task_id FROM ${S}.timesheet_deletions ORDER BY requested_at LIMIT 500`)).rows) {
			try {
				await deleteTask(key, d.task_id);
				await q(`DELETE FROM ${S}.timesheet_deletions WHERE task_id = $1`, [d.task_id]);
				n.deleted++;
			} catch (e) {
				if (e instanceof TimesheetError && e.status === 409) throw e; // the key: stop here
				await q(`UPDATE ${S}.timesheet_deletions SET last_error = $2 WHERE task_id = $1`, [d.task_id, String(e?.message ?? e).slice(0, 1000)]);
				n.failed++;
			}
		}

		const { rows } = await q(
			`SELECT t.id, t.work_date, t.minutes, t.description, t.billable, t.updated_at::text AS updated_stamp, t.timesheet_task_id, t.timesheet_task_user_id,
				t.timesheet_start, t.timesheet_end, t.timesheet_break_seconds,
				e.name AS employee_name, e.timesheet_user_id, p.name AS project_name, p.timesheet_project_id,
				(t.billing_id IS NOT NULL OR t.billed_tag_entry_id IS NOT NULL) AS billed,
				-- paid: its transaction carries the shared tag "paid" (the customer paid), or a posted pay run paid it
				(t.billing_paid OR COALESCE(b.entry_paid AND b.status = 'posted', false) OR COALESCE(r.status = 'posted', false)) AS paid
			FROM ${S}.time_entries t JOIN ${S}.employees e ON e.id = t.employee_id
			LEFT JOIN ${S}.projects p ON p.id = t.project_id LEFT JOIN ${S}.pay_runs r ON r.id = t.pay_run_id LEFT JOIN ${S}.billings b ON b.id = t.billing_id
			WHERE t.push_status IN ('pending', 'failed')
				OR (t.push_status = 'ledger_only' AND e.timesheet_user_id IS NOT NULL AND p.timesheet_project_id IS NOT NULL)
			ORDER BY t.id LIMIT 500`,
		);
		for (const row of rows) {
			const done = (status, error, extra = {}) =>
				q(
					// The task id is kept whatever happens; the entry is only "synced" if nobody changed it meanwhile.
					`UPDATE ${S}.time_entries SET timesheet_task_id = COALESCE($3, timesheet_task_id), timesheet_task_user_id = COALESCE($4, timesheet_task_user_id),
						timesheet_start = COALESCE($5, timesheet_start), timesheet_end = COALESCE($6, timesheet_end), timesheet_break_seconds = COALESCE($7, timesheet_break_seconds),
						timesheet_last_update_ms = COALESCE($8, timesheet_last_update_ms),
						push_status = CASE WHEN updated_at::text = $2 THEN $9 ELSE push_status END, push_error = CASE WHEN updated_at::text = $2 THEN $10 ELSE push_error END,
						pushed_at = CASE WHEN $9 = 'synced' THEN now() ELSE pushed_at END
					WHERE id = $1`,
					[row.id, row.updated_stamp, extra.task_id ?? null, extra.user ?? null, extra.start ?? null, extra.end ?? null, extra.breaks ?? null, extra.last_update ?? null, status, error.slice(0, 1000)],
				);
			if (!row.timesheet_project_id) {
				await done("ledger_only", row.project_name ? `The project ${row.project_name} isn't in timesheet.io, so this time stays in Ledger.` : "No project: timesheet.io needs one, so this time stays in Ledger.");
				n.ledger_only++;
				continue;
			}
			if (!row.timesheet_user_id) {
				await done("ledger_only", `${row.employee_name} isn't linked to a timesheet.io account yet (they are linked by email once they track time there), so this time stays in Ledger.`);
				n.ledger_only++;
				continue;
			}
			try {
				const t = timesFor(row, timeZone);
				const fields = { projectId: row.timesheet_project_id, description: row.description, startDateTime: t.start, endDateTime: t.end, billable: row.billable, billed: row.billed, paid: row.paid };
				let task = null;
				if (row.timesheet_task_id && row.timesheet_task_user_id && row.timesheet_task_user_id !== row.timesheet_user_id) {
					// Moved to another person: timesheet.io can't change a task's owner, so it is made again under them.
					await deleteTask(key, row.timesheet_task_id);
				} else if (row.timesheet_task_id) {
					try {
						task = await updateTask(key, row.timesheet_task_id, { ...fields, deleted: false });
					} catch (e) {
						if (!(e instanceof TimesheetError && e.status === 404)) throw e; // deleted there: made again
					}
				}
				task ??= await createTask(key, { ...fields, userId: row.timesheet_user_id });
				const last = Number(task.lastUpdate);
				const taskId = String(task.id ?? row.timesheet_task_id);
				const { rowCount } = await done("synced", "", { task_id: taskId, user: row.timesheet_user_id, start: t.start, end: t.end, breaks: t.breaks, last_update: Number.isFinite(last) ? Math.trunc(last) : null });
				// Deleted in Ledger while this was being sent: its task goes too, or the next pull would bring the time back.
				if (rowCount === 0) await q(`INSERT INTO ${S}.timesheet_deletions (task_id, requested_by) VALUES ($1, $2) ON CONFLICT (task_id) DO NOTHING`, [taskId, "sync"]);
				n.sent++;
			} catch (e) {
				if (e instanceof TimesheetError && e.status === 409) throw e; // the key: stop here
				await done("failed", String(e?.message ?? e));
				n.failed++;
			}
		}
		if (n.failed) await ctx.dashboard.notify({ key: "timesheet-push", title: `${n.failed} time ${n.failed === 1 ? "change" : "changes"} couldn't be sent to timesheet.io`, body: "They are tried again on the next sync. The Time tab shows why.", level: "warning", link: "/apps/employees" }).catch(() => {});
		else if (n.sent || n.deleted) await ctx.dashboard.dismiss("timesheet-push").catch(() => {});
		return n;
	}

	/**
	 * Sends Ledger's changes, pulls timesheet.io's, then sends what the pull found Ledger must win.
	 * Ledger wins: a change made in Ledger and not yet sent, and any billed or paid entry, is never
	 * overwritten by timesheet.io; Ledger's version is sent back instead.
	 */
	function sync(settings, who, orgId) {
		return serial(orgId, () => syncNow(settings, who));
	}

	/** Hours deleted in timesheet.io: gone here too, and out of the clearing account. */
	async function dropPulled(id, who) {
		const OPEN = `id = $1 AND billing_id IS NULL AND pay_run_id IS NULL AND billed_tag_entry_id IS NULL AND push_status = 'synced'`;
		const { rows } = await q(`SELECT clearing_entry_id FROM ${S}.time_entries WHERE ${OPEN}`, [id]);
		if (rows.length === 0) return; // changed in Ledger meanwhile: it stays
		// The clearing transaction first, as when a person deletes the hours.
		await reverseThenDelete(id, rows[0].clearing_entry_id, `Reversal: billable hours of time entry ${id} (deleted in timesheet.io by ${who})`.slice(0, 500), undefined, async () =>
			(await q(`DELETE FROM ${S}.time_entries WHERE ${OPEN} RETURNING id`, [id])).rows,
		);
	}

	async function syncNow(settings, who) {
		const key = checkKey(settings.timesheet_api_key);
		const log = await q(`INSERT INTO ${S}.timesheet_syncs (started_by) VALUES ($1) RETURNING id`, [who]);
		const finish = (ok, summary) => q(`UPDATE ${S}.timesheet_syncs SET finished_at = now(), succeeded = $2, summary = $3 WHERE id = $1`, [log.rows[0].id, ok, summary.slice(0, 2000)]);
		try {
			const sent = await push(settings);
			const days = Number.isInteger(settings.timesheet_sync_days) ? settings.timesheet_sync_days : 60;
			const since = daysAgo(days);
			const { tasks, complete } = await tasksSince(key, since);

			const known = new Map(); // timesheet task id → our entry
			for (const r of (
				await q(
					`SELECT id, timesheet_task_id, timesheet_last_update_ms, work_date, push_status, (billing_id IS NOT NULL OR pay_run_id IS NOT NULL OR billed_tag_entry_id IS NOT NULL) AS locked
					FROM ${S}.time_entries WHERE timesheet_task_id IS NOT NULL`,
				)
			).rows)
				known.set(r.timesheet_task_id, r);
			const deleting = new Set((await q(`SELECT task_id FROM ${S}.timesheet_deletions`)).rows.map((r) => r.task_id));
			const employees = new Map();
			const byEmail = new Map();
			for (const r of (await q(`SELECT id, lower(email) AS email, timesheet_user_id FROM ${S}.employees`)).rows) {
				if (r.timesheet_user_id) employees.set(r.timesheet_user_id, r.id);
				else if (r.email) byEmail.set(r.email, r.id);
			}
			const projects = new Map();
			for (const r of (await q(`SELECT id, name, timesheet_project_id, timesheet_project_name, timesheet_client_name FROM ${S}.projects WHERE timesheet_project_id IS NOT NULL`)).rows) projects.set(r.timesheet_project_id, r);

			const n = { added: 0, updated: 0, removed: 0, kept: 0, skipped: 0, employees: 0, projects: 0, linked: 0 };
			// Ledger's shared projects (Ledger 0.46.0), read once, for matching new timesheet.io projects by name.
			const ledgerProjects = ctx.projects ? await ctx.projects.list().catch(() => null) : null;
			const seen = new Set();
			// Ledger wins: send Ledger's version back on the push after the pull.
			const keep = async (have) => {
				await q(`UPDATE ${S}.time_entries SET push_status = 'pending', push_error = '' WHERE id = $1 AND push_status IN ('synced', 'failed')`, [have.id]);
				n.kept++;
			};
			const mine = (have) => have.locked || have.push_status === "pending" || have.push_status === "failed";

			async function employeeFor(u) {
				if (employees.has(u.id)) return employees.get(u.id);
				let id = u.email ? byEmail.get(u.email) : undefined;
				if (id !== undefined) {
					await q(`UPDATE ${S}.employees SET timesheet_user_id = $2, updated_at = now() WHERE id = $1`, [id, u.id]);
					byEmail.delete(u.email); // linked now: a second account with the same email is someone else
				} else {
					const name = u.name || `timesheet.io user ${u.id.slice(0, 8)}`;
					for (const candidate of [name, `${name} (timesheet.io)`.slice(0, 200), `${name.slice(0, 150)} (timesheet.io ${u.id.slice(0, 8)})`]) {
						const r = await q(
							`INSERT INTO ${S}.employees (name, email, employee_number, timesheet_user_id, created_by) VALUES ($1, $2, $3, $4, $5)
							ON CONFLICT DO NOTHING RETURNING id`,
							[candidate, u.email, u.number, u.id, who],
						);
						if (r.rows.length) {
							id = r.rows[0].id;
							break;
						}
					}
					if (id === undefined) id = (await q(`SELECT id FROM ${S}.employees WHERE timesheet_user_id = $1`, [u.id])).rows[0]?.id;
					if (id === undefined) throw new TimesheetError(500, `Could not add the employee ${name}.`);
					n.employees++;
				}
				employees.set(u.id, id);
				return id;
			}

			async function projectFor(p) {
				if (!p) return null;
				const have = projects.get(p.id);
				if (have) {
					if (have.timesheet_project_name !== p.name || have.timesheet_client_name !== p.client) {
						// Renamed in timesheet.io: the project follows, unless it has a name of its own in Ledger
						// (renamed there, or a Ledger project the timesheet.io project was linked to).
						const r = await q(
							`UPDATE ${S}.projects SET name = CASE WHEN name = timesheet_project_name THEN $2 ELSE name END, timesheet_project_name = $2, timesheet_client_name = $3 WHERE id = $1 RETURNING name`,
							[have.id, p.name, p.client],
						);
						Object.assign(have, { name: r.rows[0]?.name ?? have.name, timesheet_project_name: p.name, timesheet_client_name: p.client });
					}
					return have.id;
				}
				// A project made in Ledger with the same name, not linked yet, is linked to it. Otherwise a new
				// project: its customer is the one the same timesheet.io client's other projects are billed to (those
				// still as timesheet.io has them first: a linked Ledger project has a customer of its own),
				// else a customer with the client's name. A person links or assigns the rest on the People tab.
				const same = (await q(`SELECT id, name FROM ${S}.projects WHERE timesheet_project_id IS NULL AND lower(btrim(name)) = lower(btrim($1)) ORDER BY is_active DESC, id LIMIT 1`, [p.name])).rows[0];
				if (same) {
					const r = await q(
						`UPDATE ${S}.projects SET timesheet_project_id = $2, timesheet_project_name = $3, timesheet_client_name = $4, bill_rate_cents = COALESCE(bill_rate_cents, $5)
						WHERE id = $1 AND timesheet_project_id IS NULL AND NOT EXISTS (SELECT 1 FROM ${S}.projects WHERE timesheet_project_id = $2) RETURNING id, name`,
						[same.id, p.id, p.name, p.client, p.rate_cents],
					);
					if (r.rows.length) {
						await q(`UPDATE ${S}.time_entries SET push_status = 'pending', push_error = '' WHERE project_id = $1 AND push_status = 'ledger_only'`, [same.id]);
						projects.set(p.id, { id: same.id, name: same.name, timesheet_project_name: p.name, timesheet_client_name: p.client });
						n.linked++;
						return same.id;
					}
				}
				let customerId = null;
				if (p.client) {
					const before = (
						await q(`SELECT customer_entity_id FROM ${S}.projects WHERE timesheet_client_name = $1 AND customer_entity_id IS NOT NULL GROUP BY customer_entity_id
						ORDER BY count(*) FILTER (WHERE name = timesheet_project_name) DESC, count(*) DESC, customer_entity_id LIMIT 1`, [p.client])
					).rows[0];
					const known = before ? await ctx.entities.get(Number(before.customer_entity_id)).catch(() => null) : null;
					if (known?.is_customer && known.is_active !== false) customerId = known.id;
					else {
						const match = await ctx.entities.find(p.client);
						if (match?.is_customer) customerId = match.id;
					}
				}
				// A project of that name in Ledger's Projects (the customer's above first, then one with no
				// customer, then any one if it is the only one): the new project stands for it.
				let lp = null;
				if (ledgerProjects) {
					const named = ledgerProjects.filter((x) => x.name.trim().toLowerCase() === p.name.trim().toLowerCase());
					lp = named.find((x) => customerId !== null && String(x.entity_id) === String(customerId)) ?? named.find((x) => x.entity_id === null) ?? (named.length === 1 ? named[0] : null);
				}
				const r = await q(
					`INSERT INTO ${S}.projects (name, customer_entity_id, bill_rate_cents, timesheet_project_id, timesheet_project_name, timesheet_client_name, ledger_project_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
					ON CONFLICT (timesheet_project_id) DO UPDATE SET timesheet_project_name = EXCLUDED.timesheet_project_name RETURNING id, name`,
					[lp ? lp.name.slice(0, 200) : p.name, lp ? lp.entity_id : customerId, p.rate_cents, p.id, p.name, p.client, lp ? lp.id : null, who],
				);
				if (lp) n.linked++;
				projects.set(p.id, { id: r.rows[0].id, name: r.rows[0].name, timesheet_project_name: p.name, timesheet_client_name: p.client });
				n.projects++;
				return r.rows[0].id;
			}

			// Its task was deleted in timesheet.io, or is gone from there.
			const gone = async (have) => {
				if (mine(have)) await keep(have); // made again in timesheet.io
				else {
					await dropPulled(have.id, who);
					n.removed++;
				}
			};
			for (const raw of tasks) {
				const t = readTask(raw);
				if (!t) {
					// One Ledger can't use as it is now (running again, no end, no user) is still in timesheet.io:
					// the hours Ledger has for it stay (they aren't "gone from timesheet.io" below), unless it was deleted there.
					const id = typeof raw?.id === "string" ? raw.id.slice(0, 200) : null;
					if (id !== null) seen.add(id);
					const have = id === null ? undefined : known.get(id);
					if (have && raw.deleted === true && !deleting.has(id)) await gone(have);
					else n.skipped++;
					continue;
				}
				seen.add(t.id);
				if (deleting.has(t.id)) continue; // deleted in Ledger; the deletion is on its way
				const have = known.get(t.id);
				if (t.deleted) {
					if (have) await gone(have);
					continue;
				}
				if (have && t.last_update_ms !== null && have.timesheet_last_update_ms !== null && BigInt(t.last_update_ms) === have.timesheet_last_update_ms) continue; // unchanged
				if (have && mine(have)) {
					await keep(have);
					continue;
				}
				const employeeId = await employeeFor(t.user);
				const projectId = await projectFor(t.project);
				const r = await q(
					`INSERT INTO ${S}.time_entries (employee_id, project_id, work_date, minutes, description, billable, source, timesheet_task_id, timesheet_last_update_ms,
						timesheet_task_user_id, timesheet_start, timesheet_end, timesheet_break_seconds, push_status, clearing_status, created_by)
					VALUES ($1, $2, $3, $4, $5, $6, 'timesheet', $7, $8, $9, $10, $11, $12, 'synced', 'pending', $13)
					ON CONFLICT (timesheet_task_id) DO UPDATE SET employee_id = EXCLUDED.employee_id, project_id = EXCLUDED.project_id, work_date = EXCLUDED.work_date,
						minutes = EXCLUDED.minutes, description = EXCLUDED.description, billable = EXCLUDED.billable,
						timesheet_last_update_ms = EXCLUDED.timesheet_last_update_ms, timesheet_task_user_id = EXCLUDED.timesheet_task_user_id,
						timesheet_start = EXCLUDED.timesheet_start, timesheet_end = EXCLUDED.timesheet_end, timesheet_break_seconds = EXCLUDED.timesheet_break_seconds, clearing_status = 'pending', updated_at = now()
					WHERE ${S}.time_entries.billing_id IS NULL AND ${S}.time_entries.pay_run_id IS NULL AND ${S}.time_entries.billed_tag_entry_id IS NULL AND ${S}.time_entries.push_status = 'synced'
					RETURNING (xmax = 0) AS inserted`,
					[employeeId, projectId, t.work_date, t.minutes, t.description, t.billable, t.id, t.last_update_ms, t.user.id, t.start, t.end, t.break_seconds, who],
				);
				if (r.rows.length === 0) {
					// Changed in Ledger meanwhile: Ledger wins.
					const now = (await q(`SELECT id FROM ${S}.time_entries WHERE timesheet_task_id = $1`, [t.id])).rows[0];
					if (now) await keep(now);
				} else if (r.rows[0].inserted) n.added++;
				else n.updated++;
			}
			// Entries whose task is gone from timesheet.io (only when the whole window was read).
			if (complete && tasks.length > 0)
				for (const [taskId, have] of known) if (!seen.has(taskId) && have.work_date > since) await gone(have);

			const after = n.kept ? await push(settings) : { sent: 0, failed: 0, ledger_only: 0, deleted: 0 };
			const out = { sent: sent.sent + after.sent, failed: after.failed || sent.failed, deleted: sent.deleted + after.deleted, ledger_only: sent.ledger_only };
			const parts = [`${tasks.length} entries read since ${since}: ${n.added} added, ${n.updated} updated, ${n.removed} removed`];
			if (out.sent || out.deleted) parts.push(`${out.sent} sent to timesheet.io${out.deleted ? `, ${out.deleted} deleted there` : ""}`);
			if (n.kept) parts.push(`${n.kept} changed in both places: Ledger's version kept and sent back`);
			if (out.failed) parts.push(`${out.failed} couldn't be sent (tried again next time)`);
			if (n.employees) parts.push(`${n.employees} new employees (set their pay rates)`);
			if (n.projects) parts.push(`${n.projects} new projects`);
			if (n.linked) parts.push(`${n.linked} linked to projects of the same name in Ledger`);
			if (n.skipped) parts.push(`${n.skipped} skipped (still running or no length)`);
			if (!complete) parts.push("stopped at 10,000 entries: lower the days to pull");
			const summary = `${parts.join("; ")}.`;
			await finish(true, summary);
			await postClearing(); // hours added or changed by the pull (already in this organization's queue)
			await refreshTodos();
			return { summary, ...n, ...out };
		} catch (e) {
			await finish(false, String(e?.message ?? e)).catch(() => {});
			throw e;
		}
	}

	async function pushCounts() {
		const { rows } = await q(
			`SELECT count(*) FILTER (WHERE push_status = 'pending')::int AS to_send, count(*) FILTER (WHERE push_status = 'failed')::int AS not_sent,
				count(*) FILTER (WHERE push_status = 'ledger_only')::int AS ledger_only, (SELECT count(*)::int FROM ${S}.timesheet_deletions) AS deletions
			FROM ${S}.time_entries`,
		);
		return rows[0];
	}

	ctx.route("GET", "/timesheet/status", async () => {
		const s = await ctx.settings.get();
		return { configured: Boolean(s.timesheet_api_key), auto_sync: s.timesheet_auto_sync === true, on_sign_in: s.timesheet_sync_on_login !== false, days: s.timesheet_sync_days ?? 60, last_sync: await lastSync(), ...(await pushCounts()) };
	});

	ctx.route("POST", "/timesheet/test", async () => {
		try {
			const me = await profile(checkKey((await ctx.settings.get()).timesheet_api_key));
			const name = [me?.displayName, me?.email].filter((v) => typeof v === "string" && v).join(" · ").slice(0, 300);
			return { ok: true, account: name || "connected" };
		} catch (e) {
			throw asHttp(e);
		}
	});

	ctx.route("POST", "/timesheet/sync", async (req) => {
		try {
			return await sync(await ctx.settings.get(), req.user.username, req.user.organization?.id ?? 1);
		} catch (e) {
			throw asHttp(e);
		}
	});

	// ---- overview, to-dos, search, import ---------------------------------------
	ctx.route("GET", "/accounts", async () => {
		const list = (await ctx.ledger.listAccounts()).filter((a) => !a.hidden);
		return { data: list.map((a) => ({ code: a.code, name: a.name, type: a.type, currency: a.currency, kind: a.kind ?? null, parent_code: a.parent_code ?? null })) };
	});

	ctx.route("GET", "/summary", async (req) => {
		const s = await ctx.settings.get();
		const { rows } = await q(
			`SELECT
				(SELECT count(*)::int FROM ${S}.employees WHERE is_active) AS employees,
				(SELECT COALESCE(sum(t.minutes), 0)::int FROM ${S}.time_entries t WHERE t.pay_run_id IS NULL) AS unpaid_minutes,
				(SELECT COALESCE(sum(t.minutes), 0)::int FROM ${S}.time_entries t WHERE t.billable AND ${UNBILLED}) AS unbilled_minutes,
				(SELECT COALESCE(sum(round(t.minutes * ${RATE} / 60.0)), 0)::bigint FROM ${S}.time_entries t JOIN ${S}.employees e ON e.id = t.employee_id
					LEFT JOIN ${S}.projects p ON p.id = t.project_id WHERE t.billable AND ${UNBILLED}) AS unbilled_cents`,
		);
		return {
			...rows[0],
			role: req.user.role,
			root: req.user.root === true,
			currency: currencyOf(s),
			accounts: Object.fromEntries(["wages_expense_account", "employer_cost_account", "payroll_liabilities_account"].map((k) => [k, s[k] || null])),
			billable_hours: await billableAccountIfMade(currencyOf(s)),
			timesheet: { configured: Boolean(s.timesheet_api_key), auto_sync: s.timesheet_auto_sync === true, last_sync: await lastSync() },
			shared_projects: sharedProjects(),
		};
	});

	async function refreshTodos() {
		try {
			const { rows } = await q(
				`SELECT (SELECT count(*)::int FROM ${S}.employees WHERE is_active AND pay_rate_cents = 0) AS no_rate,
					(SELECT count(DISTINCT p.id)::int FROM ${S}.projects p JOIN ${S}.time_entries t ON t.project_id = p.id
						WHERE p.customer_entity_id IS NULL AND t.billable AND ${UNBILLED}) AS no_customer`,
			);
			const todo = async (key, count, title) => {
				if (count > 0) {
					await ctx.dashboard.todo({ key, title, link: "/apps/employees" });
					await ctx.dashboard.reopen(key);
				} else await ctx.dashboard.complete(key);
			};
			await todo("pay-rates", rows[0].no_rate, `Set the pay rate of ${rows[0].no_rate} ${rows[0].no_rate === 1 ? "employee" : "employees"}`);
			await todo("project-customers", rows[0].no_customer, `Choose the customer for ${rows[0].no_customer} ${rows[0].no_customer === 1 ? "project" : "projects"} with billable hours`);
		} catch (e) {
			ctx.log.warn("could not update the dashboard", { error: String(e?.message ?? e) });
		}
	}

	ctx.search.provide(async (query, { limit }) => {
		const { rows } = await q(`SELECT id, name, email, pay_type FROM ${S}.employees WHERE name ILIKE $1 OR email ILIKE $1 ORDER BY lower(name) LIMIT $2`, [
			`%${query.replace(/[\\%_]/g, "\\$&")}%`,
			Math.min(limit, 10),
		]);
		return rows.map((r) => ({ title: r.name, subtitle: ["Employee", r.pay_type, r.email].filter(Boolean).join(" · "), href: `/apps/employees?employee=${r.id}` }));
	});

	ctx.imports.provide({
		label: "Employees",
		description: "People and their pay and billing rates. Names already here are skipped.",
		fields: [
			{ key: "name", label: "Name", required: true },
			{ key: "email", label: "Email" },
			{ key: "employee_number", label: "Employee number" },
			{ key: "pay_type", label: "Pay type", help: "hourly or salary (hourly when empty)" },
			{ key: "pay_rate", label: "Pay rate", type: "money", help: "Per hour, or per pay run for salary" },
			{ key: "bill_rate", label: "Billing rate per hour", type: "money" },
			{ key: "withholding_percent", label: "Withholding %", type: "number" },
			{ key: "employer_cost_percent", label: "Employer cost %", type: "number" },
		],
		async handler(rows, { dryRun, user }) {
			const errors = [];
			const have = new Set((await q(`SELECT lower(name) AS name FROM ${S}.employees`)).rows.map((r) => r.name));
			const add = [];
			let skipped = 0;
			for (const r of rows) {
				const name = String(r.name ?? "").trim();
				const fail = (message) => errors.push({ row: r._row, message });
				const payType = String(r.pay_type ?? "hourly").trim().toLowerCase() || "hourly";
				const pct = (v) => (v === null || v === undefined ? 0 : Number(v));
				const money = (v) => (v === null || v === undefined ? 0 : Number(v));
				if (name === "" || name.length > 200) fail("the name must be 1 to 200 characters");
				else if (payType !== "hourly" && payType !== "salary") fail(`pay type "${payType}" must be hourly or salary`);
				else if ([money(r.pay_rate), money(r.bill_rate)].some((v) => !Number.isInteger(v) || v < 0 || v > MAX_CENTS)) fail("rates must be 0 or more");
				else if ([pct(r.withholding_percent), pct(r.employer_cost_percent)].some((v) => !Number.isFinite(v) || v < 0 || v > 100)) fail("percentages must be from 0 to 100");
				else if (have.has(name.toLowerCase())) skipped++;
				else {
					have.add(name.toLowerCase());
					add.push([name, String(r.email ?? "").trim().slice(0, 200), String(r.employee_number ?? "").trim().slice(0, 100), payType, money(r.pay_rate), money(r.bill_rate), pct(r.withholding_percent), pct(r.employer_cost_percent)]);
				}
			}
			const tail = skipped ? ` ${skipped} already here, skipped.` : "";
			if (dryRun) return { summary: `Would add ${add.length} ${add.length === 1 ? "employee" : "employees"}.${tail}`, errors };
			if (errors.length) return { summary: "Nothing imported.", errors };
			if (add.length)
				await q(
					`INSERT INTO ${S}.employees (name, email, employee_number, pay_type, pay_rate_cents, bill_rate_cents, withholding_percent, employer_cost_percent, created_by)
					SELECT v->>0, v->>1, v->>2, v->>3, (v->>4)::bigint, (v->>5)::bigint, (v->>6)::numeric, (v->>7)::numeric, $2
					FROM jsonb_array_elements($1::jsonb) AS v ON CONFLICT DO NOTHING`,
					[JSON.stringify(add), user?.username ?? "import"],
				);
			return { summary: `Added ${add.length} ${add.length === 1 ? "employee" : "employees"}.${tail}` };
		},
	});

	/** A pull nobody pressed a button for, in the organizations wanted(org, settings) picks; a failure goes to the dashboard. */
	const pullInBackground = (who, wanted) =>
		ctx.orgs
			.forEach(async (org) => {
				const s = await ctx.settings.get();
				if (!s.timesheet_api_key || !wanted(org, s)) return;
				try {
					await sync(s, who, org.id);
					await ctx.dashboard.dismiss("timesheet-sync");
				} catch (e) {
					await ctx.dashboard.notify({ key: "timesheet-sync", title: "Pulling hours from timesheet.io failed", body: String(e?.message ?? e).slice(0, 500), level: "warning", link: "/settings/m/employees" });
				}
			})
			.catch((e) => ctx.log.warn("timesheet.io sync failed", { error: String(e?.message ?? e) }));

	// ---- shared tags: what others say about the module's entries -----------------------------
	// A tag belongs to the entry: another module (Sales, when it invoices or is paid) or a person can
	// set or remove it. The module's record follows the tag; nothing is ever posted because of one.
	/** The time entries a journal entry was posted for (its links "time:<id>" from this module); none for a reversal. */
	async function timeEntriesOf(entryId) {
		let entry;
		try {
			entry = await ctx.ledger.getJournalEntry(entryId);
		} catch {
			return [];
		}
		if ((entry.reverses_id !== null && entry.reverses_id !== undefined) || (entry.reversed_by_id !== null && entry.reversed_by_id !== undefined)) return [];
		return entry.links.filter((l) => l.module_id === ctx.id).map((l) => /^time:(\d{1,15})$/.exec(l.ref)?.[1]).filter(Boolean);
	}

	async function onTagChange(c) {
		const entryId = c.entry_id;
		if (c.tag === "paid") {
			// Shown on the billing, read-only: the module doesn't take payments.
			// The hours' tasks in timesheet.io are marked paid (or not) to match.
			const paid = c.action === "set";
			const SEND = `push_status = 'pending', push_error = '', updated_at = now()`;
			const a = await q(`UPDATE ${S}.time_entries SET billing_paid = $2, ${SEND} WHERE billing_journal_entry_id = $1 AND billing_id IS NOT NULL AND billing_paid <> $2`, [entryId, paid]);
			const b = await q(`UPDATE ${S}.time_entries SET billing_paid = $2, ${SEND} WHERE clearing_entry_id = $1 AND billing_paid <> $2`, [entryId, paid]);
			const old = await q(`UPDATE ${S}.billings SET entry_paid = $2 WHERE journal_entry_id = $1 AND status = 'posted' AND entry_paid <> $2 RETURNING id`, [entryId, paid]);
			if (old.rows.length) await q(`UPDATE ${S}.time_entries SET ${SEND} WHERE billing_id = ANY($1::bigint[])`, [old.rows.map((r) => r.id)]);
			if (a.rowCount || b.rowCount || old.rows.length) await pushTagChange();
			return;
		}
		if (c.tag !== "billed") return;
		if (c.action === "set") {
			// On a billing's own entry it only confirms what the module has.
			const own = await q(`UPDATE ${S}.time_entries SET billing_tagged = true WHERE billing_journal_entry_id = $1 AND billing_id IS NOT NULL`, [entryId]);
			const old = await q(`UPDATE ${S}.billings SET entry_tagged = true WHERE journal_entry_id = $1 AND status = 'posted'`, [entryId]);
			if (own.rowCount || old.rowCount) return;
			// On an entry this module posted for hours that aren't billed here: they are billed, so not offered again.
			const ids = await timeEntriesOf(entryId);
			if (ids.length) {
				const { rowCount } = await q(
					`UPDATE ${S}.time_entries SET billed_tag_entry_id = $1, push_status = 'pending', push_error = '', updated_at = now()
					WHERE id = ANY($2::bigint[]) AND billing_id IS NULL AND billed_tag_entry_id IS NULL`,
					[entryId, ids],
				);
				if (rowCount) await pushTagChange(); // billed in timesheet.io too
			}
			return;
		}
		// "billed" taken off: hours someone else had marked billed are billable again...
		const freed = await q(`UPDATE ${S}.time_entries SET billed_tag_entry_id = NULL, push_status = 'pending', push_error = '', updated_at = now() WHERE billed_tag_entry_id = $1`, [entryId]);
		if (freed.rowCount) await pushTagChange(); // not billed in timesheet.io any more
		// ...and so are hours billed here. Their journal entry is not reversed (nothing is posted for a
		// tag); it stays on the time entry (billing_journal_entry_id) and is reversed if the hours are
		// billed here again, or the hours are billed once more when someone puts the tag back.
		const { rows } = await q(`SELECT id, billing_id FROM ${S}.time_entries WHERE billing_journal_entry_id = $1 AND billing_id IS NOT NULL`, [entryId]);
		if (rows.length === 0) return; // (a billing from before 0.4.0 keeps its hours: its one entry covers them all)
		await q(
			`UPDATE ${S}.time_entries SET billing_id = NULL, billed_rate_cents = NULL, billed_amount_cents = NULL, billing_tagged = false, billing_paid = false,
				push_status = 'pending', push_error = '', updated_at = now()
			WHERE id = ANY($1::bigint[])`,
			[rows.map((r) => r.id)],
		);
		await ctx.ledger.unlinkJournalEntry(entryId, BILLED_TAG.ref).catch(() => false); // the older mark says the same
		for (const id of new Set(rows.map((r) => String(r.billing_id)))) await retotal(id, 'tag "billed" removed');
		await pushTagChange();
	}
	/** A tag changed the billed or paid state of some hours: send it to timesheet.io now, not at the next sync. */
	async function pushTagChange() {
		const org = await ctx.orgs.current().catch(() => null);
		pushSoonIn(org?.id ?? 1);
	}
	if (ctx.tags)
		ctx.tags.onChange(async (c) => {
			if (c.module_id === ctx.id) return; // the module's own changes are already in its tables
			try {
				await onTagChange(c);
			} catch (e) {
				ctx.log.warn("could not follow a tag change", { entry: c.entry_id, tag: c.tag, error: String(e?.message ?? e) });
			}
		});

	// At startup, in every organization: projects that stand for one in Ledger's Projects take its name and
	// customer, in case they changed while the module wasn't running (or a restore brought older rows back).
	if (ctx.projects)
		setTimeout(() => {
			ctx.orgs.forEach(() => followLedgerProjects()).catch((e) => ctx.log.warn("could not follow Ledger's projects", { error: String(e?.message ?? e) }));
		}, 2000);

	// Once at startup, in every organization (each step skips what is already done):
	// - billings made before 0.4.0 have one journal entry for the whole billing: it gets the Billed link
	//   too, so older modules find all billed hours the same way (the same ref again only updates the link);
	// - billed entries that don't carry the shared tags yet (billed before 0.11.0, on a Ledger before
	//   0.23.0, or when tagging failed) get "billed" and their customer, and "paid" is read from them.
	setTimeout(() => {
		ctx.orgs
			.forEach(async (org) => {
				const { rows } = await q(`SELECT id, journal_entry_id, customer_entity_id, entry_tagged FROM ${S}.billings WHERE status = 'posted' AND journal_entry_id IS NOT NULL`);
				for (const r of rows) {
					try {
						const entry = await ctx.ledger.getJournalEntry(r.journal_entry_id);
						if (entry.reversed_by_id !== null) continue;
						// From Ledger 0.28.0 entries with the same link show as linked to each other, which billings
						// of different customers aren't: there the older mark goes, the tag "billed" says it.
						const marked = entry.links.some((l) => l.module_id === ctx.id && l.ref === BILLED_TAG.ref);
						if (typeof ctx.ledger.relateEntries === "function") {
							if (marked) await ctx.ledger.unlinkJournalEntry(r.journal_entry_id, BILLED_TAG.ref);
						} else if (!marked) await ctx.ledger.linkJournalEntry(r.journal_entry_id, { ...BILLED_TAG, href: billingHref(r.id) });
						if (r.entry_tagged) continue;
						const tags = await tagBilled(r.journal_entry_id, r.customer_entity_id, r.id, undefined, true);
						if (tags) await q(`UPDATE ${S}.billings SET entry_tagged = true, entry_paid = $2 WHERE id = $1`, [r.id, isPaid(tags)]);
					} catch {
						// the entry is gone (restored from elsewhere): nothing to tag
					}
				}
				// Pay runs posted before 0.15.0: their entry and wage-cost entries are linked to each other.
				for (const r of (await q(`SELECT id, journal_entry_id FROM ${S}.pay_runs WHERE status = 'posted' AND journal_entry_id IS NOT NULL AND NOT entries_linked ORDER BY id LIMIT 2000`)).rows) {
					const costs = (await ctx.ledger.linkedEntries(`payrun-cost:${r.id}`).catch(() => [])).filter((l) => !l.reversed).map((l) => l.entry_id);
					await linkRunEntries(r.id, r.journal_entry_id, costs);
				}
				await serial(org.id, () => postClearing());
				if (ctx.tags) {
					// Tags set or taken off while the module wasn't running.
					let changed = false;
					const { rows: live } = await q(`SELECT id, clearing_entry_id, billed_tag_entry_id, billing_paid FROM ${S}.time_entries WHERE clearing_status = 'posted' AND clearing_entry_id IS NOT NULL AND billing_id IS NULL ORDER BY id LIMIT 5000`);
					for (const t of live) {
						const tags = await ctx.tags.of(t.clearing_entry_id).catch(() => null);
						if (!tags) continue;
						const billed = tags.some((x) => x.tag === "billed" && x.module_id !== ctx.id);
						const paid = tags.some((x) => x.tag === "paid");
						if (billed !== (t.billed_tag_entry_id !== null) || paid !== t.billing_paid) {
							await q(`UPDATE ${S}.time_entries SET billed_tag_entry_id = $2, billing_paid = $3, push_status = 'pending', push_error = '', updated_at = now() WHERE id = $1`, [t.id, billed ? t.clearing_entry_id : null, paid]);
							changed = true;
						}
					}
					if (changed) pushSoonIn(org.id); // timesheet.io hears of it now
				}
				if (!ctx.tags) return;
				const { rows: untagged } = await q(
					`SELECT t.id, t.billing_id, t.billing_journal_entry_id, b.customer_entity_id FROM ${S}.time_entries t JOIN ${S}.billings b ON b.id = t.billing_id
					WHERE b.status = 'posted' AND t.billing_journal_entry_id IS NOT NULL AND NOT t.billing_tagged ORDER BY t.id`,
				);
				let missed = 0;
				for (const t of untagged) {
					const tags = await tagBilled(t.billing_journal_entry_id, t.customer_entity_id, t.billing_id, undefined, true);
					if (tags) await q(`UPDATE ${S}.time_entries SET billing_tagged = true, billing_paid = $2 WHERE id = $1 AND billing_journal_entry_id = $3`, [t.id, isPaid(tags), t.billing_journal_entry_id]);
					else missed++;
				}
				if (untagged.length) ctx.log.info("billed entries tagged", { tagged: untagged.length - missed, not_tagged: missed });
			})
			.catch((e) => ctx.log.warn("could not tag billed entries", { error: String(e?.message ?? e) }));
	}, 5_000).unref();

	// Records that can't work, which keep root mode from being left.
	ctx.root.onCheck(async () => {
		const { rows } = await q(
			`SELECT 'pay run ' || r.id || ' is ' || r.status || ' but has no lines' AS problem FROM ${S}.pay_runs r
				WHERE r.status <> 'draft' AND NOT EXISTS (SELECT 1 FROM ${S}.pay_run_lines l WHERE l.pay_run_id = r.id)
			UNION ALL
			SELECT 'time entry ' || t.id || ' is on reversed billing ' || b.id FROM ${S}.time_entries t JOIN ${S}.billings b ON b.id = t.billing_id WHERE b.status = 'reversed'
			UNION ALL
			SELECT 'time entry ' || t.id || ' is on reversed pay run ' || r.id FROM ${S}.time_entries t JOIN ${S}.pay_runs r ON r.id = t.pay_run_id WHERE r.status = 'reversed'`,
		);
		return rows.map((r) => `Employees: ${r.problem}.`);
	});

	// Hourly pull from timesheet.io, in every organization that turned it on.
	setInterval(() => pullInBackground("timesheet.io (hourly)", (_org, s) => s.timesheet_auto_sync === true), 3_600_000).unref();

	// Pull when someone signs in. Modules get no sign-in event, so this watches for new
	// sessions in Ledger's own table (only when they were created and for which organization).
	let signInsSince = new Date();
	let watchSignIns = true;
	setInterval(async () => {
		if (!watchSignIns) return;
		try {
			const { rows } = await q(
				`SELECT COALESCE((to_jsonb(s)->>'org_id')::int, 1) AS org_id, max(date_trunc('milliseconds', s.created_at)) AS at
				FROM public.sessions s WHERE date_trunc('milliseconds', s.created_at) > $1 GROUP BY 1`,
				[signInsSince],
			);
			if (rows.length === 0) return;
			for (const r of rows) if (r.at > signInsSince) signInsSince = r.at;
			const orgs = new Set(rows.map((r) => Number(r.org_id)));
			await pullInBackground("timesheet.io (on sign-in)", (org, s) => orgs.has(Number(org.id)) && s.timesheet_sync_on_login !== false);
		} catch (e) {
			watchSignIns = false;
			ctx.log.warn("can't see sign-ins: timesheet.io won't be pulled on sign-in", { error: String(e?.message ?? e) });
		}
	}, Number(process.env.EMPLOYEES_SIGN_IN_POLL_MS) || 15_000).unref();

	ctx.log.info("employees module ready");
}
