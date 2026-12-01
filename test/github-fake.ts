/**
 * An in-memory GitHub for the GitHub Issues adapter: the REST routes and the
 * GraphQL queries it uses, with payloads in GitHub's shapes. Records every
 * request. Never talks to the network.
 */
export interface FakeIssue {
  number: number;
  node_id: string;
  title: string;
  body: string;
  state: "OPEN" | "CLOSED";
  stateReason: "COMPLETED" | "NOT_PLANNED" | "DUPLICATE" | "REOPENED" | null;
  labels: string[];
  duplicateOf?: { number: number; nameWithOwner: string };
}

export interface FakeRequest {
  method: string;
  url: string;
  path: string;
  body: any;
  headers: Record<string, string>;
  signal: AbortSignal | null | undefined;
}

export class FakeGitHub {
  repo: Record<string, unknown> = { private: true, permissions: { admin: false, maintain: false, push: true, triage: true, pull: true } };
  repoStatus = 200;
  labels = new Set<string>();
  labelStatus = 201;
  issues = new Map<number, FakeIssue>();
  comments: { id: number; issue: number; body: string }[] = [];
  viewerCanDelete = false;
  deleteForbidden = false;
  /** Answer the next requests with this instead (rate limits, failures). */
  next: { status: number; headers?: Record<string, string>; json?: unknown }[] = [];
  requests: FakeRequest[] = [];
  private nextNumber = 1;
  private nextComment = 100;

  constructor(readonly base = "https://api.github.com") {}

  /** Adds an issue as the team would see it. */
  issue(number: number, extra: Partial<FakeIssue> = {}): FakeIssue {
    const issue: FakeIssue = { number, node_id: `I_${number}`, title: "t", body: "", state: "OPEN", stateReason: null, labels: [], ...extra };
    this.issues.set(number, issue);
    this.nextNumber = Math.max(this.nextNumber, number + 1);
    return issue;
  }

  calls(method: string, path: RegExp | string) {
    return this.requests.filter((r) => r.method === method && (typeof path === "string" ? r.path === path : path.test(r.path)));
  }

  fetch = (async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
    const path = url.startsWith(this.base) ? url.slice(this.base.length) : url;
    this.requests.push({ method, url, path, body, headers: { ...(init.headers as Record<string, string>) }, signal: init.signal });
    const forced = this.next.shift();
    if (forced) return Response.json(forced.json ?? { message: "forced" }, { status: forced.status, headers: forced.headers });
    return this.route(method, path, body);
  }) as unknown as typeof fetch;

  private route(method: string, path: string, body: any): Response {
    const p = path.split("?")[0]!;
    if (method === "GET" && p === "/repos/acme/app") {
      return this.repoStatus === 200 ? Response.json(this.repo) : Response.json({ message: "x" }, { status: this.repoStatus });
    }
    if (method === "POST" && p === "/repos/acme/app/labels") {
      if (this.labelStatus !== 201) return Response.json({ message: "Resource not accessible by personal access token" }, { status: this.labelStatus });
      if (this.labels.has(body.name.toLowerCase())) {
        return Response.json({ message: "Validation Failed", errors: [{ resource: "Label", code: "already_exists", field: "name" }] }, { status: 422 });
      }
      this.labels.add(body.name.toLowerCase());
      return Response.json({ name: body.name }, { status: 201 });
    }
    if (method === "POST" && p === "/repos/acme/app/issues") {
      const issue = this.issue(this.nextNumber, { title: body.title, body: body.body, labels: body.labels ?? [] });
      return Response.json({ number: issue.number, node_id: issue.node_id }, { status: 201 });
    }
    let m = /^\/repos\/acme\/app\/issues\/(\d+)$/.exec(p);
    if (method === "PATCH" && m) {
      const issue = this.issues.get(Number(m[1]));
      if (!issue) return Response.json({ message: "Not Found" }, { status: 404 });
      if (body.title !== undefined) issue.title = body.title;
      if (body.body !== undefined) issue.body = body.body;
      if (body.state === "closed") {
        issue.state = "CLOSED";
        issue.stateReason = body.state_reason === "not_planned" ? "NOT_PLANNED" : "COMPLETED";
      }
      return Response.json({ number: issue.number });
    }
    m = /^\/repos\/acme\/app\/issues\/(\d+)\/comments$/.exec(p);
    if (m) {
      const n = Number(m[1]);
      if (!this.issues.has(n)) return Response.json({ message: "Not Found" }, { status: 404 });
      if (method === "GET") {
        const page = Number(new URLSearchParams(path.split("?")[1]).get("page") ?? 1);
        const all = this.comments.filter((c) => c.issue === n);
        return Response.json(all.slice((page - 1) * 100, page * 100).map((c) => ({ id: c.id, body: c.body })));
      }
      const comment = { id: this.nextComment++, issue: n, body: body.body };
      this.comments.push(comment);
      return Response.json({ id: comment.id }, { status: 201 });
    }
    m = /^\/repos\/acme\/app\/issues\/comments\/(\d+)$/.exec(p);
    if (method === "PATCH" && m) {
      const comment = this.comments.find((c) => c.id === Number(m![1]));
      if (!comment) return Response.json({ message: "Not Found" }, { status: 404 });
      comment.body = body.body;
      return Response.json({ id: comment.id });
    }
    if (method === "POST" && p.endsWith("/graphql")) return this.graphql(body.query, body.variables);
    return Response.json({ message: "Not Found" }, { status: 404 });
  }

  private graphql(query: string, variables: Record<string, unknown>): Response {
    if (query.includes("deleteIssue")) {
      if (this.deleteForbidden) {
        return Response.json({ data: { deleteIssue: null }, errors: [{ type: "FORBIDDEN", message: "Resource not accessible by personal access token" }] });
      }
      const issue = [...this.issues.values()].find((i) => i.node_id === variables.id);
      if (issue) this.issues.delete(issue.number);
      this.comments = this.comments.filter((c) => c.issue !== issue?.number);
      return Response.json({ data: { deleteIssue: { clientMutationId: null } } });
    }
    const repository: Record<string, unknown> = {};
    const errors: unknown[] = [];
    for (const [, alias, number] of query.matchAll(/(?:(\w+): )?issue\(number: (\d+)\)/g)) {
      const key = alias ?? "issue";
      const issue = this.issues.get(Number(number));
      if (!issue) {
        repository[key] = null;
        errors.push({ type: "NOT_FOUND", path: ["repository", key], message: `Could not resolve to an Issue with the number of ${number}.` });
        continue;
      }
      repository[key] = query.includes("viewerCanDelete")
        ? { id: issue.node_id, body: issue.body, viewerCanDelete: this.viewerCanDelete }
        : {
            state: issue.state,
            stateReason: issue.stateReason,
            title: issue.title,
            body: issue.body,
            labels: { nodes: issue.labels.map((name) => ({ name })) },
            duplicateOf: issue.duplicateOf
              ? { number: issue.duplicateOf.number, repository: { nameWithOwner: issue.duplicateOf.nameWithOwner } }
              : null,
          };
    }
    return Response.json(errors.length ? { data: { repository }, errors } : { data: { repository } });
  }
}
