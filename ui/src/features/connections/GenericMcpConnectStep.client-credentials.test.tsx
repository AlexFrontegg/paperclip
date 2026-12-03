// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_CLIENT_CREDENTIALS_FIELDS, newCustomHeaderRow, type GenericClientCredentialsFields } from "@/pages/apps/generic-mcp-connect";
import { GenericMcpConnectStep } from "./GenericMcpConnectStep";

vi.mock("@/api/tools", () => ({ toolsApi: {} }));
vi.mock("@/pages/apps/AppLogo", () => ({ AppLogo: () => null }));

describe("Client credentials in the custom server step", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function render(input: {
    authMode: "auto" | "oauth_client_credentials";
    clientCredentials?: GenericClientCredentialsFields;
    onAuthModeChange?: (mode: string) => void;
    onClientCredentialsChange?: (next: GenericClientCredentialsFields) => void;
  }) {
    await act(async () => {
      root.render(
        <GenericMcpConnectStep
          link="https://mcp.example/mcp" name="" needsKey={false} keyValue="" onKeyChange={() => undefined}
          authMode={input.authMode} onAuthModeChange={input.onAuthModeChange ?? (() => undefined)}
          headers={[newCustomHeaderRow()]} onHeadersChange={() => undefined}
          oauthClientId="" onOAuthClientIdChange={() => undefined} oauthClientSecret="" onOAuthClientSecretChange={() => undefined}
          clientCredentials={input.clientCredentials ?? EMPTY_CLIENT_CREDENTIALS_FIELDS}
          onClientCredentialsChange={input.onClientCredentialsChange ?? (() => undefined)}
          advancedOpen onAdvancedOpenChange={() => undefined} guidance={null} submitting={false}
          onBack={() => undefined} onConnect={() => undefined} machineSignIn={null}
        />,
      );
    });
  }

  const input = (id: string) => container.querySelector<HTMLInputElement>(`#${id}`);

  async function typeInto(element: HTMLInputElement, value: string) {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(element, value);
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("offers the client credentials option and reports it when picked", async () => {
    const onAuthModeChange = vi.fn();
    await render({ authMode: "auto", onAuthModeChange });
    const option = [...container.querySelectorAll('[role="radio"]')].find((item) => item.textContent?.includes("Client credentials"));
    expect(option).toBeDefined();
    await act(async () => { (option as HTMLElement).click(); });
    expect(onAuthModeChange).toHaveBeenCalledWith("oauth_client_credentials");
  });

  it("asks for a required client ID and secret and the token URL, scope and audience", async () => {
    await render({ authMode: "oauth_client_credentials" });
    expect(input("generic-mcp-client-id")?.placeholder).toBe("Required");
    expect(input("generic-mcp-client-secret")?.placeholder).toBe("Required");
    for (const id of ["generic-mcp-tokenUrl", "generic-mcp-scope", "generic-mcp-audience"]) {
      expect(input(id), id).not.toBeNull();
    }
    expect(container.textContent).toContain("Paperclip gets an access token from the token URL");
  });

  it("passes each field change to the parent with the other fields unchanged", async () => {
    const onClientCredentialsChange = vi.fn();
    const current = { ...EMPTY_CLIENT_CREDENTIALS_FIELDS, scope: "read" };
    await render({ authMode: "oauth_client_credentials", clientCredentials: current, onClientCredentialsChange });
    await typeInto(input("generic-mcp-tokenUrl")!, "https://auth.example.com/oauth/token");
    expect(onClientCredentialsChange).toHaveBeenLastCalledWith({ ...current, tokenUrl: "https://auth.example.com/oauth/token" });
  });

  it("shows the token URL error for a value that is not a full URL", async () => {
    await render({
      authMode: "oauth_client_credentials",
      clientCredentials: { ...EMPTY_CLIENT_CREDENTIALS_FIELDS, tokenUrl: "auth.example.com/token" },
    });
    expect(container.textContent).toContain("Enter a full token URL");
  });
});
