import type {
  CloudProjectGetSkillInput,
  CloudProjectRemoveSkillInput,
  CloudProjectSkillDetail,
  CloudProjectSkillSummary,
  CloudProjectUpsertSkillInput,
} from "@t3tools/contracts/cloudProjects";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { CloudProjectSkillsSectionView } from "./CloudProjectSkillsSection";

const cloudProjectId = "atlas_proj_1";

const sampleSkills: ReadonlyArray<CloudProjectSkillSummary> = [
  {
    id: "sk_1",
    projectId: cloudProjectId,
    name: "wayfinder",
    description: "Chart and work through a decision-ticket map.",
    source: "https://github.com/mattpocock/skills/tree/558baad/wayfinder",
    filePaths: ["SKILL.md", "agents/openai.yaml"],
    createdAt: 1735450000000,
    updatedAt: 1735450000000,
  },
];

const sampleSkillDetail: CloudProjectSkillDetail = {
  id: "sk_1",
  projectId: cloudProjectId,
  name: "wayfinder",
  description: "Chart and work through a decision-ticket map.",
  source: "https://github.com/mattpocock/skills/tree/558baad/wayfinder",
  files: [
    { path: "SKILL.md", content: "# Wayfinder\nUse a decision map." },
    { path: "agents/openai.yaml", content: "interface:\n  display_name: Wayfinder\n" },
  ],
  createdAt: 1735450000000,
  updatedAt: 1735450000000,
};

it("lists skills, views and edits SKILL.md and companion files, blocks duplicate creates, clears description explicitly, and removes a skill", async () => {
  const getCalls: Array<CloudProjectGetSkillInput> = [];
  const upsertCalls: Array<CloudProjectUpsertSkillInput> = [];
  const removeCalls: Array<CloudProjectRemoveSkillInput> = [];

  await using screen = await render(
    <CloudProjectSkillsSectionView
      disabled={false}
      cloudProjectId={cloudProjectId}
      skills={sampleSkills}
      onGetSkill={async (input) => {
        getCalls.push(input);
        return { ok: true, skill: sampleSkillDetail };
      }}
      onSaveSkill={async (input) => {
        upsertCalls.push(input);
        return {
          ok: true,
          skill: {
            ...sampleSkillDetail,
            name: input.name,
            files: input.files ?? sampleSkillDetail.files,
          },
        };
      }}
      onRemoveSkill={async (input) => {
        removeCalls.push(input);
        return { ok: true };
      }}
    />,
  );

  await expect.element(screen.getByText("wayfinder")).toBeInTheDocument();
  await expect
    .element(screen.getByText("Chart and work through a decision-ticket map."))
    .toBeInTheDocument();
  await expect.element(screen.getByText("SKILL.md")).toBeInTheDocument();
  await expect.element(screen.getByText("agents/openai.yaml")).toBeInTheDocument();

  // Open existing skill, switch to companion file, add another companion file, clear description, and save.
  await screen.getByRole("button", { name: "View or edit skill wayfinder" }).click();
  const editDialog = page.getByRole("dialog");
  await expect.element(editDialog).toBeInTheDocument();
  expect(getCalls).toEqual([{ cloudProjectId, skillId: "sk_1" }]);

  await userEvent.clear(editDialog.getByLabelText("Description (optional)"));
  await editDialog.getByRole("button", { name: "agents/openai.yaml" }).click();
  const editorTextarea = editDialog.getByRole("textbox", {
    name: "Contents of agents/openai.yaml",
  });
  await expect.element(editorTextarea).toHaveValue("interface:\n  display_name: Wayfinder\n");

  const addFileInput = editDialog.getByLabelText("Companion file path");
  await userEvent.fill(addFileInput, "references/guide.md");
  await editDialog.getByRole("button", { name: "Add", exact: true }).click();
  await userEvent.fill(
    editDialog.getByRole("textbox", { name: "Contents of references/guide.md" }),
    "# Guide",
  );

  await editDialog.getByRole("button", { name: "Save skill" }).click();
  await expect.element(editDialog).not.toBeInTheDocument();
  expect(upsertCalls).toHaveLength(1);
  expect(upsertCalls[0]).toMatchObject({
    cloudProjectId,
    skillId: "sk_1",
    name: "wayfinder",
    description: "",
    files: [
      { path: "SKILL.md", content: "# Wayfinder\nUse a decision map." },
      { path: "agents/openai.yaml", content: "interface:\n  display_name: Wayfinder\n" },
      { path: "references/guide.md", content: "# Guide" },
    ],
  });

  // Add skill rejects duplicate normalized names (case-insensitively) and sends createOnly: true for new names.
  await screen.getByRole("button", { name: "Add skill" }).click();
  const createDialog = page.getByRole("dialog");
  await userEvent.fill(createDialog.getByLabelText("Skill name"), "Wayfinder");
  await userEvent.fill(
    createDialog.getByRole("textbox", { name: "Contents of SKILL.md" }),
    "---\nname: wayfinder\ndescription: Duplicate\n---\n# Duplicate",
  );
  await expect
    .element(createDialog.getByRole("alert"))
    .toHaveTextContent("A skill named wayfinder already exists. Edit the existing skill instead.");
  await expect.element(createDialog.getByRole("button", { name: "Add skill" })).toBeDisabled();

  await userEvent.fill(createDialog.getByLabelText("Skill name"), "grilling");
  await userEvent.fill(
    createDialog.getByRole("textbox", { name: "Contents of SKILL.md" }),
    "---\nname: grilling\ndescription: Structured interviews.\n---\n# Grilling",
  );
  await createDialog.getByRole("button", { name: "Add skill" }).click();
  await expect.element(createDialog).not.toBeInTheDocument();
  expect(upsertCalls).toHaveLength(2);
  expect(upsertCalls[1]).toMatchObject({
    cloudProjectId,
    createOnly: true,
    name: "grilling",
    files: [
      {
        path: "SKILL.md",
        content: "---\nname: grilling\ndescription: Structured interviews.\n---\n# Grilling",
      },
    ],
  });

  // Remove existing skill via confirmation dialog.
  await screen.getByRole("button", { name: "Remove skill wayfinder" }).click();
  const confirmDialog = page.getByRole("dialog");
  await expect
    .element(confirmDialog.getByRole("heading", { name: "Remove skill?" }))
    .toBeInTheDocument();
  await confirmDialog.getByRole("button", { name: "Remove skill" }).click();
  await expect.element(confirmDialog).not.toBeInTheDocument();
  expect(removeCalls).toEqual([{ cloudProjectId, skillId: "sk_1" }]);
});

it("supports read-only viewing when write/remove permissions are absent", async () => {
  await using screen = await render(
    <CloudProjectSkillsSectionView
      disabled={false}
      canWrite={false}
      canRemove={false}
      cloudProjectId={cloudProjectId}
      skills={sampleSkills}
      onGetSkill={async () => ({ ok: true, skill: sampleSkillDetail })}
      onSaveSkill={async () => ({ ok: false, message: "should not be called" })}
      onRemoveSkill={async () => ({ ok: false, message: "should not be called" })}
    />,
  );

  await expect.element(screen.getByRole("button", { name: "Add skill" })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Remove skill wayfinder" }))
    .not.toBeInTheDocument();

  await screen.getByRole("button", { name: "View skill wayfinder" }).click();
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByRole("button", { name: "Save skill" })).not.toBeInTheDocument();
  await expect
    .element(dialog.getByRole("textbox", { name: "Contents of SKILL.md" }))
    .toHaveAttribute("readonly");
  await dialog.getByRole("button", { name: "Close", exact: true }).first().click();
  await expect.element(dialog).not.toBeInTheDocument();
});
