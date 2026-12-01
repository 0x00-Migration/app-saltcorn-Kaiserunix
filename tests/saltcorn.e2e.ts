import { test, expect, type AppWindow } from "acdev/test";

async function createFirstAdmin(app: AppWindow, email = "admin@dopame.local", password = "Password123!") {
  // First boot redirects to /auth/create_first_user
  await expect(app.getByRole("button", { name: /Create user/i })).toBeVisible({ timeout: 30000 });
  await app.getByLabel(/E-mail/i).fill(email);
  await app.getByLabel(/^Password$/i).fill(password);
  await app.getByRole("button", { name: /Create user/i }).click();
  // Verify authenticated home loads and session cookie survives page navigation
  await expect(app.getByRole("link", { name: /Tables/i }).first()).toBeVisible({ timeout: 15000 });
  await app.getByRole("link", { name: "Tables" }).first().click();
  await expect(app.getByRole("link", { name: /Create table/i })).toBeVisible({ timeout: 15000 });
}

async function gotoPath(app: AppWindow, path: string) {
  await app.getByLabel("Open path").fill(path);
  await app.getByRole("button", { name: "Open entered path" }).click();
}

async function finishWizardSteps(app: AppWindow, doneLocator: ReturnType<AppWindow["getByRole"]>) {
  for (let step = 0; step < 6; step++) {
    if (await doneLocator.isVisible()) return;
    const finishBtn = app.getByRole("button", { name: /^Finish/i }).first();
    if (await finishBtn.isVisible()) {
      await finishBtn.click();
    } else {
      const nextBtn = app.getByRole("button", { name: /^Next/i }).first();
      if (await nextBtn.isVisible()) {
        await nextBtn.click();
      } else {
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  await expect(doneLocator).toBeVisible({ timeout: 15000 });
}

test(
  "Core features 1-4 via pure semantic controls (+10): admin signup, table+fields, List+Edit views, accessible page composer & data entry",
  { timeout: 120000 },
  async ({ app }) => {
    await createFirstAdmin(app!);

    // Core Feature 2: Create Table "Projects" and add fields (Title, Score)
    await gotoPath(app!, "/table/new");
    await app!.getByLabel(/Table name/i).fill("Projects");
    await app!.getByRole("button", { name: /^Create$/i }).click();
    const addFieldLink = app!.getByRole("link", { name: /Add field/i });
    await expect(addFieldLink).toBeVisible({ timeout: 15000 });

    // Add String field: Title
    await addFieldLink.click();
    await app!.getByLabel(/^Label$/i).fill("Title");
    await app!.getByLabel(/^Type$/i).selectOption("String");
    await app!.getByRole("button", { name: /^Next/i }).first().click();
    await finishWizardSteps(app!, addFieldLink);
    await expect(app!.getByText("Title")).toBeVisible({ timeout: 15000 });

    // Add Integer field: Score
    await addFieldLink.click();
    await app!.getByLabel(/^Label$/i).fill("Score");
    await app!.getByLabel(/^Type$/i).selectOption("Integer");
    await app!.getByRole("button", { name: /^Next/i }).first().click();
    await finishWizardSteps(app!, addFieldLink);
    await expect(app!.getByText("Score")).toBeVisible({ timeout: 15000 });

    // Core Feature 3a: Create List View "ProjectsList"
    await gotoPath(app!, "/viewedit/new");
    await app!.getByLabel(/View name/i).fill("ProjectsList");
    await app!.getByLabel(/View pattern/i).selectOption("List");
    await app!.getByLabel(/^Table$/i).selectOption("Projects");
    await app!.getByRole("button", { name: /Configure/i }).click();
    await expect(app!.getByRole("button", { name: /^Next/i }).first()).toBeVisible({ timeout: 20000 });
    await finishWizardSteps(app!, app!.getByRole("link", { name: /Create view/i }));
    await expect(app!.getByText("ProjectsList")).toBeVisible({ timeout: 15000 });

    // Core Feature 3b: Create Edit View "ProjectsEdit"
    await gotoPath(app!, "/viewedit/new");
    await app!.getByLabel(/View name/i).fill("ProjectsEdit");
    await app!.getByLabel(/View pattern/i).selectOption("Edit");
    await app!.getByLabel(/^Table$/i).selectOption("Projects");
    await app!.getByRole("button", { name: /Configure/i }).click();
    await expect(app!.getByRole("button", { name: /^Next/i }).first()).toBeVisible({ timeout: 20000 });
    await app!.getByRole("button", { name: /^Next/i }).first().click();
    // Set destination to Back to referer so submitting on combined Page returns to the Page
    const destSelect = app!.getByLabel(/Destination type/i);
    await expect(destSelect).toBeVisible({ timeout: 15000 });
    await destSelect.selectOption("Back to referer");
    await finishWizardSteps(app!, app!.getByRole("link", { name: /Create view/i }));
    await expect(app!.getByText("ProjectsEdit")).toBeVisible({ timeout: 15000 });

    // Core Feature 4: Create Page "ProjectHub" and compose BOTH views using Accessible Page Composer (NO drag-and-drop!)
    await gotoPath(app!, "/pageedit/new");
    await app!.getByLabel(/^Name$/i).fill("ProjectHub");
    await app!.getByLabel(/^Title$/i).fill("Project Hub");
    await app!.getByRole("button", { name: /^Save$/i }).click();

    // Use Accessible Page Composer controls strictly by semantic role/label
    const viewSelect = app!.getByLabel("Select View");
    await expect(viewSelect).toBeVisible({ timeout: 20000 });
    await viewSelect.selectOption("ProjectsList");
    await app!.getByRole("button", { name: "Insert View into Page" }).click();
    await expect(app!.getByText(/Inserted view "ProjectsList"/i)).toBeVisible();

    await viewSelect.selectOption("ProjectsEdit");
    await app!.getByRole("button", { name: "Insert View into Page" }).click();
    await expect(app!.getByText(/Inserted view "ProjectsEdit"/i)).toBeVisible();

    // Verify Move Up / Move Down semantic controls work
    await app!.getByRole("button", { name: /Move up block 2/i }).click();
    await expect(app!.getByText(/Moved "View: ProjectsEdit" up/i)).toBeVisible();
    await app!.getByRole("button", { name: /Move down block 1/i }).click();
    await expect(app!.getByText(/Moved "View: ProjectsEdit" down/i)).toBeVisible();

    // Save the page
    await app!.getByRole("button", { name: "Save Page" }).first().click();
    await expect(app!.getByText("ProjectHub")).toBeVisible({ timeout: 15000 });

    // Open combined page, enter data through Edit view, verify it renders in List view
    await gotoPath(app!, "/page/ProjectHub");
    await expect(app!.getByLabel(/Title/i)).toBeVisible({ timeout: 15000 });
    await app!.getByLabel(/Title/i).fill("Dopame Launch");
    await app!.getByLabel(/Score/i).fill("98");
    await app!.getByRole("button", { name: /Save/i }).click();

    await expect(app!.getByText("Dopame Launch")).toBeVisible({ timeout: 15000 });
    await expect(app!.getByText("98")).toBeVisible();
  }
);

test(
  "Bonus +15 Callable Actions & +20 4 New Dopame Tools + in-page confirm modal",
  { timeout: 120000 },
  async ({ app }) => {
    await createFirstAdmin(app!, "tools@dopame.local", "Password123!");

    // Exercise all 5 supervisor callable actions (+15)
    const actionResults = await app!.evaluate<any>(`(async () => {
      const api = window.__saltcornAcdeActions;
      if (!api) return { missing: true };
      const r1 = await api.invoke("create_table_with_fields", {
        tableName: "Tasks",
        fields: [
          { label: "Title", type: "String", required: true },
          { label: "Status", type: "String" },
          { label: "Points", type: "Integer" }
        ]
      });
      const r2 = await api.invoke("create_table_views", { tableName: "Tasks" });
      const r3 = await api.invoke("compose_page_with_views", {
        pageName: "TaskBoard",
        title: "Task Board",
        heading: "Team Tasks",
        views: ["TasksList", "TasksEdit"]
      });
      const r4 = await api.invoke("insert_table_record", {
        tableName: "Tasks",
        row: { title: "Verify Actions", status: "Done", points: 45 }
      });
      const r5 = await api.invoke("query_table_records", { tableName: "Tasks" });
      const rBad = await api.invoke("create_table_with_fields", { tableName: "" });
      const rBadType = await api.invoke("create_table_with_fields", {
        tableName: "Tasks",
        fields: [{ label: "Ghost", type: "NonExistentType" }]
      });
      const rConflict = await api.invoke("create_table_views", {
        tableName: "Tasks",
        listViewName: "TasksEdit",
        createEdit: false
      });
      return { names: api.names, r1, r2, r3, r4, r5, rBad, rBadType, rConflict };
    })()`);

    expect(actionResults.missing).toBeUndefined();
    expect(actionResults.names.length).toBe(5);
    expect(actionResults.r1.ok).toBe(true);
    expect(actionResults.r2.ok).toBe(true);
    expect(actionResults.r3.ok).toBe(true);
    expect(actionResults.r4.ok).toBe(true);
    expect(actionResults.r5.ok).toBe(true);
    expect(actionResults.r5.output.rowCount).toBe(1);
    expect(actionResults.rBad.error.code).toBe("bad_args");
    expect(actionResults.rBadType.error.code).toBe("bad_args");
    expect(actionResults.rConflict.error.code).toBe("conflict");

    // Verify combined page created by supervisor action renders the inserted record
    await gotoPath(app!, "/page/TaskBoard");
    await expect(app!.getByText("Verify Actions")).toBeVisible({ timeout: 15000 });

    // Open Dopame Tools Hub (/acde-tools) and verify ALL 4 New Features (+20)
    await app!.getByRole("link", { name: "Open Dopame Tools" }).click();
    await expect(app!.getByRole("heading", { name: /Dopame OS Studio Tools/i })).toBeVisible({ timeout: 15000 });

    // New Feature 1: Orphaned & Broken Entities Health Audit
    await app!.getByRole("button", { name: "Refresh Audit" }).click();
    await expect(app!.getByText(/Health score:/i)).toBeVisible();
    await expect(app!.getByText(/No orphaned views detected/i)).toBeVisible();

    // New Feature 2: Field-Deletion Impact Analyzer
    await app!.getByRole("tab", { name: /Field-Deletion Impact/i }).click();
    await app!.getByRole("button", { name: "Analyze Field Impact" }).click();
    await expect(app!.getByText(/Risk: HIGH/i)).toBeVisible({ timeout: 10000 });
    await expect(app!.getByText("TasksList")).toBeVisible();

    // New Feature 3: Constraint-Aware Sample Data Generator
    await app!.getByRole("tab", { name: /Sample Data Generator/i }).click();
    await app!.getByLabel("Sample row count").fill("4");
    await app!.getByRole("button", { name: "Preview Sample Rows" }).click();
    await expect(app!.getByText(/Preview ready: 4 constraint-compliant rows/i)).toBeVisible({ timeout: 10000 });
    await app!.getByRole("button", { name: /Generate & Insert Rows/i }).click();
    await expect(app!.getByText(/Inserted 4 sample rows into Tasks/i)).toBeVisible({ timeout: 10000 });

    // New Feature 4: Table Data Quality & Schema Profiler
    await app!.getByRole("tab", { name: /Data Quality Profiler/i }).click();
    await app!.getByRole("button", { name: "Profile Table" }).click();
    await expect(app!.getByText(/Profiled Tasks: 5 rows/i)).toBeVisible({ timeout: 10000 });
    await expect(app!.getByText(/average completeness/i)).toBeVisible();

    // Verify safe fingerprint-checked Undo Last Batch preserves manually inserted rows
    await app!.getByRole("tab", { name: /Sample Data Generator/i }).click();
    await app!.getByRole("button", { name: /Undo Last Batch/i }).click();
    await expect(app!.getByText(/Removed 4 sample rows from Tasks/i)).toBeVisible({ timeout: 10000 });
    await app!.getByRole("tab", { name: /Data Quality Profiler/i }).click();
    await app!.getByRole("button", { name: "Profile Table" }).click();
    await expect(app!.getByText(/Profiled Tasks: 1 rows/i)).toBeVisible({ timeout: 10000 });

    // Verify in-page accessible confirm dialog replaces native confirm() on field delete
    await gotoPath(app!, "/table/Tasks");
    const delBtn = app!.getByRole("button", { name: /Delete Status/i });
    await expect(delBtn).toBeVisible({ timeout: 15000 });
    await delBtn.click();
    await expect(app!.getByRole("dialog")).toBeVisible({ timeout: 10000 });
    await expect(app!.getByText(/Field Deletion Impact Preview/i)).toBeVisible({ timeout: 10000 });
    await app!.getByRole("button", { name: "Cancel" }).click();
    await expect(app!.getByRole("dialog")).not.toBeVisible();
  }
);
