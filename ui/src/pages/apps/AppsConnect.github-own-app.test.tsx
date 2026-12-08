// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CONNECTABLE_APP_DEFINITIONS } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AppsConnect } from "./AppsConnect";

vi.mock("@/api/companies-query", () => ({ useAccountIdentity: () => ({ userId: "board-user", settled: true, failed: false }), resolveAccountUserId: async () => "board-user" }));
vi.mock("@/api/connection-intents", () => ({ connectionIntentsApi: { setupOptions: vi.fn(), setPhase: vi.fn().mockResolvedValue({}) } }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: vi.fn() }) }));

const listGalleryMock = vi.hoisted(() => vi.fn());
const connectAppMock = vi.hoisted(() => vi.fn());
const mockParams = vi.hoisted(() => ({ appKey: undefined as string | undefined }));

vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: {
  getExperimental: async () => ({ enableChatConnectors: false }),
  get: async () => ({ defaultEnvironmentId: "local-env" }),
  getGeneral: async () => ({}),
} }));

vi.mock("@/api/tools", () => ({
  toolsApi: {
    syncAggregatorApps: vi.fn().mockResolvedValue({ apps: [], sync: { status: "idle" }, discovery: { availability: "available" } }),
    listGallery: (companyId: string) => listGalleryMock(companyId),
    listApplications: vi.fn().mockResolvedValue({ applications: [] }),
    listConnections: vi.fn().mockResolvedValue({ connections: [] }),
    listConnectionGrants: vi.fn().mockResolvedValue({ grants: [] }),
    getConnection: vi.fn(),
    getConnectionInstalls: vi.fn().mockResolvedValue({ installs: [{ targetType: "company", targetId: "company-1" }] }),
    connectApp: (companyId: string, input: unknown) => connectAppMock(companyId, input),
    getAwsSetup: vi.fn(),
    startOAuth: vi.fn(),
    finishApp: vi.fn().mockResolvedValue({}),
    putConnectionInstalls: vi.fn().mockResolvedValue({ connectionId: "conn-github", installs: [] }),
    getCloudConnectorEnrollment: vi.fn().mockResolvedValue({ configured: false, status: "not_configured", origins: [] }),
    startCloudConnectorEnrollment: vi.fn(),
  },
}));

vi.mock("@/api/agents", () => ({ agentsApi: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/lib/browserNavigation", () => ({ navigateTopLevel: vi.fn() }));
vi.mock("@/lib/router", () => ({
  useNavigate: () => vi.fn(),
  useParams: () => mockParams,
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { id: "company-1", name: "Paperclip" } }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ pushToast: vi.fn() }) }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const GITHUB = CONNECTABLE_APP_DEFINITIONS.find((app) => app.slug === "github")!;
const GITHUB_MANAGED = {
  ...GITHUB,
  ownershipAvailability: { ...GITHUB.ownershipAvailability, platform_shared: true },
};
const GITHUB_CONNECTED = {
  connectionId: "conn-github",
  application: { id: "app-github", name: "GitHub" },
  connection: { id: "conn-github" },
  actions: { readOnly: [], canMakeChanges: [] },
  catalog: [],
  suggestedDefaults: {},
  auth: { kind: "oauth", startUrl: "https://github.com/login/oauth/authorize?state=opaque" },
};

async function flushReact() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(document.body.querySelectorAll("button")).find((button) => button.textContent?.trim() === text);
}

function radioContaining(text: string): HTMLButtonElement | undefined {
  return Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
    (button) => button.textContent?.includes(text),
  );
}

async function openAccessAdvanced() {
  const change = Array.from(document.body.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === "Change" && button.getAttribute("aria-expanded") === "false",
  );
  if (!change) return;
  await act(async () => { change.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await flushReact();
}

describe("AppsConnect — own GitHub App sign-in", () => {
  let container: HTMLDivElement;
  let mountedRoot: Root | null;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(window, "open").mockReturnValue({
      closed: false, location: { assign: vi.fn(), href: "about:blank" }, focus: vi.fn(), close: vi.fn(), sessionStorage: window.sessionStorage,
    } as unknown as Window);
    window.sessionStorage.clear();
    mockParams.appKey = "github";
    container = document.createElement("div");
    document.body.appendChild(container);
    mountedRoot = null;
    connectAppMock.mockResolvedValue(GITHUB_CONNECTED);
  });

  afterEach(async () => {
    if (mountedRoot) await act(async () => mountedRoot?.unmount());
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  async function render() {
    const root = createRoot(container);
    mountedRoot = root;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider><AppsConnect /></TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    await flushReact();
  }

  async function chooseOwnGitHubApp() {
    await openAccessAdvanced();
    const customApp = radioContaining("Use your own GitHub App");
    expect(customApp).toBeTruthy();
    await act(async () => { customApp!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await flushReact();
  }

  it("allows an organization's own GitHub App from the shared sign-in setup", async () => {
    listGalleryMock.mockResolvedValue({ apps: [GITHUB_MANAGED] });
    await render();
    expect(container.querySelector("#curated-oauth-client-id")).toBeNull();

    await chooseOwnGitHubApp();
    const clientId = container.querySelector<HTMLInputElement>("#curated-oauth-client-id");
    const clientSecret = container.querySelector<HTMLInputElement>("#curated-oauth-client-secret");
    expect(clientId).toBeTruthy();
    expect(clientSecret).toBeTruthy();
    await act(async () => {
      setInputValue(clientId!, "github-app-client");
      setInputValue(clientSecret!, "github-app-secret");
    });
    await flushReact();
    await act(async () => { buttonByText("Continue to GitHub")!.click(); });
    await flushReact();

    expect(connectAppMock).toHaveBeenLastCalledWith("company-1", expect.objectContaining({
      galleryKey: "github", connectionMethodKey: "own-oauth",
      oauthClient: { clientId: "github-app-client", clientSecret: "github-app-secret" },
    }));
  });

  it("does not ask for a client when the server configures its own GitHub App", async () => {
    listGalleryMock.mockResolvedValue({ apps: [{ ...GITHUB_MANAGED, deploymentOAuthClient: true }] });
    await render();

    await chooseOwnGitHubApp();
    expect(container.querySelector("#curated-oauth-client-id")).toBeNull();
    expect(container.querySelector("#curated-oauth-client-secret")).toBeNull();
    expect(container.textContent).toContain("Signs in with the GitHub OAuth app configured on this server.");
    await act(async () => { buttonByText("Continue to GitHub")!.click(); });
    await flushReact();

    expect(connectAppMock).toHaveBeenLastCalledWith("company-1", expect.objectContaining({
      galleryKey: "github", connectionMethodKey: "own-oauth",
    }));
    expect(connectAppMock.mock.lastCall?.[1]).not.toHaveProperty("oauthClient");
  });
});
