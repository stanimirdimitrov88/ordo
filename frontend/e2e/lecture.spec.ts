import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
test("a lecture becomes a cited note, two tutor threads and a scheduled review", async ({
  page,
}, info) => {
  page.setDefaultTimeout(7500);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  await page.screenshot({ path: info.outputPath("desktop-start.png") });
  await page.getByLabel("Space name").fill("Learning systems");
  await page.getByRole("button", { name: "Create space", exact: true }).click();
  const pdf = execFileSync("../.venv/bin/python", [
    "-c",
    [
      "import pymupdf,sys",
      "d=pymupdf.open()",
      "p=d.new_page()",
      'p.insert_text((60,80),"Students utilize retrieval in order to remember a concept.")',
      "sys.stdout.buffer.write(d.tobytes())",
    ].join("\n"),
  ]);
  await page.getByLabel("Import source files").setInputFiles({
    name: "Retrieval.pdf",
    mimeType: "application/pdf",
    buffer: pdf,
  });
  await expect(
    page.getByRole("button", { name: /Retrieval.pdf.*passages/ }),
  ).toBeVisible();
  await page.getByLabel("Summary model").selectOption("fixture-alt");
  const summaryRequest = page.waitForRequest((r) =>
    r.url().endsWith("/summaries"),
  );
  await page.getByRole("button", { name: /Summarize/ }).click();
  expect((await summaryRequest).postDataJSON().model).toBe("fixture-alt");
  const body = page.getByRole("textbox", { name: "Note body" });
  await expect(body).toContainText("Students utilize");
  await body.getByRole("link").click();
  await expect(page.getByRole("dialog")).toContainText("p. 1");
  await page.getByRole("button", { name: "Close dialog" }).click();
  await body.click();
  await page.keyboard.press("Home");
  await body.evaluate((el) => {
    const node = el.querySelector("p")!.firstChild!;
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, "Students utilize retrieval".length);
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await page.getByLabel("Simplify selection").selectOption("shorter");
  await expect(body).toContainText("Students use retrieval");
  await page.getByRole("button", { name: "View original passage" }).click();
  await expect(
    page.getByText("Students utilize retrieval", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Revert", exact: true }).click();
  await expect(body).toContainText("Students utilize retrieval");
  await page.getByRole("button", { name: "Tutor", exact: true }).click();
  await page
    .getByLabel("Tutor question")
    .fill("What does retrieval help students remember?");
  await expect(page.getByLabel("Direct tutor model")).toHaveValue("");
  await page.getByLabel("Direct tutor model").selectOption("fixture-alt");
  const tutorRequest = page.waitForRequest(
    (r) => r.url().endsWith("/chat/direct") && r.method() === "POST",
  );
  await page.getByLabel("Send question").click();
  expect((await tutorRequest).postDataJSON().model).toBe("fixture-alt");
  await expect(page.getByText("Direct tutor", { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("desktop-study.png") });
  await page.getByTitle("Hand off to other tutor").click();
  await expect(page.getByText("Socratic tutor", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close tutor" }).click();
  await page
    .getByRole("button", { name: "Active recall", exact: true })
    .click();
  await page.getByRole("button", { name: "Generate questions" }).click();
  await page.getByRole("button", { name: "Sure", exact: true }).click();
  await page
    .getByLabel("Your answer", { exact: true })
    .fill("Recalling a concept helps me remember it.");
  await page.getByRole("button", { name: "Reveal answer" }).click();
  await expect(
    page.getByText("Recalling a concept helps me remember it.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Reference answer" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Good", exact: true }).click();
  await expect(page.getByText(/Rated Good/)).toBeVisible();
  await page.reload();
  await page
    .getByRole("button", { name: "Active recall", exact: true })
    .click();
  await expect(page.getByText("1 review")).toBeVisible();
  await page.getByRole("button", { name: /1 review/ }).click();
  await page.locator(".recall-history summary").first().click();
  await expect(
    page.getByText("Recalling a concept helps me remember it.", {
      exact: true,
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Study notes", exact: true }).click();
  await page.getByRole("button", { name: /Summary of Retrieval.pdf/ }).click();
  await expect(body).toContainText("Students utilize");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByLabel("Open navigation")).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await page.screenshot({ path: info.outputPath("mobile-study.png") });
  expect(errors).toEqual([]);
});

test("an open-form review can be corrected and revisited in a later session", async ({
  page,
  request,
}) => {
  const response = await request.post("/api/v1/spaces", {
    data: { title: "Optics seminar" },
  });
  const space = await response.json();
  await page.goto("/");
  await page.getByRole("button", { name: /Optics seminar/ }).click();
  await page.getByRole("button", { name: "New module" }).click();
  await page.getByRole("dialog").getByLabel("Title").fill("Light");
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect(page.getByLabel("Filter by module")).toContainText("Light");
  await page.getByLabel("Import source files").setInputFiles({
    name: "light.markdown",
    mimeType: "text/markdown",
    buffer: Buffer.from(
      "# Reflection\n\nThe angle of incidence equals the angle of reflection.",
    ),
  });
  await expect(
    page.getByRole("button", { name: /light.markdown.*passages/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Deadlines", exact: true }).click();
  await page.getByRole("button", { name: "Add deadline" }).click();
  await page.getByLabel("Title", { exact: true }).fill("Midterm");
  await page.getByLabel("Due date").fill("2030-01-15T12:00");
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Midterm", { exact: true })).toBeVisible();
  await page
    .getByRole("button", { name: "Active recall", exact: true })
    .click();
  await page.getByLabel("Q&A", { exact: true }).uncheck();
  await page.getByLabel("Cloze", { exact: true }).uncheck();
  await page.getByRole("button", { name: "Generate questions" }).click();
  await page.getByLabel("Your answer").fill("They are unrelated.");
  await page.getByRole("button", { name: "Sure", exact: true }).click();
  await page.getByRole("button", { name: "Grade answer" }).click();
  await expect(page.getByText(/Rated Again/)).toBeVisible();
  await page.getByText("Correct grade", { exact: true }).click();
  await page.getByLabel("Corrected score").fill("80");
  await page.getByRole("button", { name: "Save correction" }).click();
  await expect(page.getByText(/Rated Good/)).toBeVisible();
  await page.reload();
  const queue = await (
    await request.get("/api/v1/spaces/" + space.id + "/recall/queue")
  ).json();
  expect(queue.concepts[0].review_count).toBe(1);
  expect(queue.concepts[0].misconception).toBe(false);
  const history = await (
    await request.get(
      "/api/v1/spaces/" + space.id + "/recall/concepts/" + queue.concepts[0].id,
    )
  ).json();
  expect(history.attempts[0]).toMatchObject({
    original_rating: "Again",
    effective_rating: "Good",
    corrected_score: 80,
  });
});

test("the tutor composer auto-expands, caps height, submits on Enter, and resets cleanly", async ({
  page,
  request,
}) => {
  await request.post("/api/v1/spaces", {
    data: { title: "Composer check" },
  });
  await page.goto("/");
  await page.getByRole("button", { name: /Composer check/ }).click();
  await page.getByRole("button", { name: "Tutor", exact: true }).click();

  const input = page.getByLabel("Tutor question");
  await expect(input).toBeVisible();
  const initialStyle = await input.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      resize: cs.resize,
      overflowY: cs.overflowY,
      height: el.getBoundingClientRect().height,
    };
  });
  expect(initialStyle.resize).toBe("none");
  expect(initialStyle.overflowY).toBe("hidden");
  expect(initialStyle.height).toBeGreaterThanOrEqual(34);
  expect(initialStyle.height).toBeLessThanOrEqual(48);

  await input.click();
  await page.keyboard.type("First line");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("Second line");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("Third line");
  const multiLineHeight = await input.evaluate(
    (el) => el.getBoundingClientRect().height,
  );
  expect(multiLineHeight).toBeGreaterThan(initialStyle.height + 20);

  await input.fill(
    Array.from({ length: 14 }, (_, i) => `Line ${i + 1} of a long question`).join(
      "\n",
    ),
  );
  const capped = await input.evaluate((el) => ({
    height: el.getBoundingClientRect().height,
    overflowY: getComputedStyle(el).overflowY,
  }));
  expect(capped.height).toBeLessThanOrEqual(196);
  expect(capped.overflowY).toBe("auto");

  await page.getByRole("button", { name: "Socratic", exact: true }).click();
  await expect(input).toHaveValue("");
  const resetAfterModeSwitch = await input.evaluate(
    (el) => el.getBoundingClientRect().height,
  );
  expect(resetAfterModeSwitch).toBeLessThanOrEqual(initialStyle.height + 2);

  await input.click();
  await page.keyboard.type("Explain active recall");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("in two lines");
  const sendRequest = page.waitForRequest(
    (r) => r.url().endsWith("/chat/socratic") && r.method() === "POST",
  );
  await page.keyboard.press("Enter");
  expect((await sendRequest).postDataJSON().message).toBe(
    "Explain active recall\nin two lines",
  );
  await expect(input).toHaveValue("");
  const resetAfterSubmit = await input.evaluate(
    (el) => el.getBoundingClientRect().height,
  );
  expect(resetAfterSubmit).toBeLessThanOrEqual(initialStyle.height + 2);
  await expect(page.getByText("Socratic tutor", { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});
