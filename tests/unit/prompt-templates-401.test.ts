// @vitest-environment jsdom
/**
 * 回归：模板 API 请求在 401 等鉴权失败时，服务端返回的是纯文本
 * "unauthorized: PI_WEB_TOKEN required (?token=…)"（非 JSON）。
 *
 * 旧实现两个请求点都是先 `response.json()` 再判 `response.ok`，
 * 纯文本响应会抛 `SyntaxError: Unexpected token 'u', "unauthoriz"... is not valid JSON`，
 * UI 上呈现为「模板读取或保存失败: SyntaxError …」，把真实原因（未登录/口令失效）
 * 掩盖掉。修复后：先判 ok，非 2xx 走 describeHttpError 生成可读消息；
 * 2xx 响应体也经 parseJsonBody 安全解析，不再在错误路径上抛 SyntaxError。
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TemplateProvider, useTemplates } from "../../web/src/components/PromptTemplates.js";
import { resetAppGlobals, setAppGlobals } from "../../web/src/app-globals.js";

const UNAUTHORIZED_TEXT = "unauthorized: PI_WEB_TOKEN required (?token=…)";

const textResponse = (status: number, body: string) =>
	({
		ok: status < 400,
		status,
		text: async () => body,
		json: async () => {
			throw new SyntaxError(`Unexpected token 'u', "${body.slice(0, 11)}"... is not valid JSON`);
		},
	}) as unknown as Response;

const jsonResponse = (data: unknown, status = 200) =>
	({
		ok: status < 400,
		status,
		text: async () => JSON.stringify(data),
		json: async () => data,
	}) as unknown as Response;

/** 挂一个最小的 TemplateProvider 消费者，通过 .template-error 读取存储错误。 */
function ErrorProbe() {
	const { templates } = useTemplates();
	// useTemplates 只暴露 templates；storageError 通过渲染层的 .template-error 节点读取。
	return createElement("div", { "data-count": templates.length });
}

let activeRoot: Root | undefined;

async function mountProvider() {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	activeRoot = root;
	setAppGlobals({ status: "open", ready: true });
	await act(async () =>
		root.render(createElement(TemplateProvider, { currentModelId: null, children: createElement(ErrorProbe) })),
	);
	return { host, root };
}

afterEach(async () => {
	await act(async () => activeRoot?.unmount());
	activeRoot = undefined;
	vi.unstubAllGlobals();
	localStorage.clear();
	resetAppGlobals();
	document.body.innerHTML = "";
});

describe("prompt templates error paths (401 plain-text body)", () => {
	it("refresh: 401 plain-text body surfaces readable message instead of SyntaxError", async () => {
		const fetcher = vi.fn(async () => textResponse(401, UNAUTHORIZED_TEXT));
		vi.stubGlobal("fetch", fetcher);

		const { host } = await mountProvider();
		// 旧实现会显示 "tpl.storageError: SyntaxError: Unexpected token 'u' ..."；
		// 修复后应包含真实原因（HTTP 401 + 服务端纯文本片段），且不含 SyntaxError。
		const banner = host.querySelector(".template-error");
		expect(banner).not.toBeNull();
		expect(banner!.textContent).toContain("401");
		expect(banner!.textContent).toContain(UNAUTHORIZED_TEXT);
		expect(banner!.textContent).not.toContain("SyntaxError");
	});

	it("mutateStored (migrate): 401 plain-text body does not throw SyntaxError either", async () => {
		localStorage.setItem("pi-web-ui:prompt-templates", JSON.stringify([{ id: "legacy-1", title: "Legacy" }]));
		const fetcher = vi.fn(async (_url: string, init?: RequestInit) =>
			init?.method === "POST" ? textResponse(401, UNAUTHORIZED_TEXT) : textResponse(401, UNAUTHORIZED_TEXT),
		);
		vi.stubGlobal("fetch", fetcher);

		const { host } = await mountProvider();
		expect(fetcher.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true);
		const banner = host.querySelector(".template-error");
		expect(banner).not.toBeNull();
		expect(banner!.textContent).toContain("401");
		expect(banner!.textContent).not.toContain("SyntaxError");
	});

	it("success path still parses JSON templates", async () => {
		const fetcher = vi.fn(async () => jsonResponse({ templates: [{ id: "t1", title: "T1" }] }));
		vi.stubGlobal("fetch", fetcher);

		const { host } = await mountProvider();
		// stored 里 1 条自定义会与内置模板合并，这里只断言 JSON 被正常解析（非 0）且无错误横幅。
		expect(host.querySelector("[data-count]")!.getAttribute("data-count")).not.toBe("0");
		expect(host.querySelector(".template-error")).toBeNull();
	});
});
