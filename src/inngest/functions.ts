import { z } from "zod";
import Sandbox from "@e2b/code-interpreter";
import OpenAI from "openai";
import { zodResponsesFunction } from "openai/helpers/zod";
import type { ResponseInput } from "openai/resources/responses/responses";
import { PROMPT, RESPONSE_PROMPT } from "./prompt";
import { inngest } from "./client";
import { getSandbox } from "./utils";
import prisma from "@/lib/prisma";
import { SANDBOX_TIMEOUT } from "./types";

const terminal = z.object({ command: z.string() });
const writeFiles = z.object({
  files: z.array(z.object({ path: z.string(), content: z.string() })),
});
const readFiles = z.object({ files: z.array(z.string()) });

const tools = [
  zodResponsesFunction({
    name: "terminal",
    description: "Run a command in the terminal",
    parameters: terminal,
  }),
  zodResponsesFunction({
    name: "createOrUpdateFiles",
    description: "Create or update files in the sandbox",
    parameters: writeFiles,
  }),
  zodResponsesFunction({
    name: "readFiles",
    description: "Read files from the sandbox",
    parameters: readFiles,
  }),
];

export const codeAgentFunction = inngest.createFunction(
  { id: "code-agent" },
  { event: "code-agent/run" },
  async ({ event, step }) => {
    const sandboxId = await step.run("get-sandbox-id", async () => {
      const sandbox = await Sandbox.create("yjwnm2zu3bj6qbkbck3z");
      await sandbox.setTimeout(SANDBOX_TIMEOUT); // 30 minutes
      return sandbox.sandboxId;
    });

    const previousMessages = await step.run(
      "get-previous-messages",
      async () => {
        const formattedMessages: ResponseInput = [];

        const messages = await prisma.message.findMany({
          where: {
            projectId: event.data.projectId,
          },
          orderBy: {
            createdAt: "desc",
          },
          take: 5, // get only the last 5 messages
        });

        for (const message of messages) {
          formattedMessages.push({
            role: message.role === "ASSISTANT" ? "assistant" : "user",
            content: message.content,
          });
        }

        return formattedMessages.reverse();
      }
    );

    const client = new OpenAI();
    const input: ResponseInput = [
      ...previousMessages,
      { role: "user", content: event.data.value },
    ];
    const files: Record<string, string> = {};
    let summary = "";

    // Terra requires Responses for tools. Replay encrypted reasoning with
    // the tool calls so each step can resume without server-side storage.
    for (let iteration = 0; iteration < 15 && !summary; iteration++) {
      const response = await step.run("coding-agent", async () => {
        const result = await client.responses.create({
          model: "gpt-6.1-terra",
          instructions: PROMPT,
          input,
          tools,
          store: false,
          include: ["reasoning.encrypted_content"],
        });
        const output = result.output.filter(
          (item) =>
            item.type === "message" ||
            item.type === "reasoning" ||
            item.type === "function_call"
        );
        return { output, text: result.output_text };
      });

      input.push(...response.output);
      const calls = response.output.filter(
        (item) => item.type === "function_call"
      );
      if (!calls.length && response.text.includes("<task_summary>")) {
        summary = response.text;
        break;
      }

      for (const call of calls) {
        const result = await step.run(call.name, async () => {
          try {
            const args = JSON.parse(call.arguments);
            const sandbox = await getSandbox(sandboxId);
            switch (call.name) {
              case "terminal": {
                const { command } = terminal.parse(args);
                const { stdout, stderr } = await sandbox.commands.run(command);
                return { output: stdout + stderr };
              }
              case "createOrUpdateFiles": {
                const updates = writeFiles.parse(args).files;
                for (const file of updates) {
                  await sandbox.files.write(file.path, file.content);
                }
                return { output: "Files updated", updates };
              }
              case "readFiles": {
                const contents = [];
                for (const path of readFiles.parse(args).files) {
                  contents.push({
                    path,
                    content: await sandbox.files.read(path),
                  });
                }
                return { output: JSON.stringify(contents) };
              }
              default:
                return { output: "Unknown tool" };
            }
          } catch (error) {
            return { output: String(error) };
          }
        });

        // Rebuild the fragment on every Inngest replay, including cached steps.
        if ("updates" in result) {
          for (const file of result.updates) {
            files[file.path] = file.content;
          }
        }
        input.push({
          type: "function_call_output",
          call_id: call.call_id,
          output: result.output,
        });
      }
    }

    const isError = !summary || Object.keys(files).length === 0;
    const responseOutput = isError
      ? ""
      : await step.run("response-generator", async () => {
          const response = await client.responses.create({
            model: "gpt-6-luna",
            instructions: RESPONSE_PROMPT,
            input: summary,
            reasoning: { effort: "none" },
            store: false,
          });
          return response.output_text || summary;
        });

    const sandboxUrl = await step.run("get-sandbox-url", async () => {
      const sandbox = await getSandbox(sandboxId);
      const host = sandbox.getHost(3000);

      return `https://${host}`;
    });

    await step.run("save-result", async () => {
      if (isError) {
        return await prisma.message.create({
          data: {
            projectId: event.data.projectId,
            content: "Something went wrong. Please try again.",
            role: "ASSISTANT",
            type: "ERROR",
          },
        });
      }

      return await prisma.message.create({
        data: {
          projectId: event.data.projectId,
          content: responseOutput,
          role: "ASSISTANT",
          type: "RESULT",
          fragment: {
            create: {
              sandboxUrl: sandboxUrl,
              title: "Fragment",
              files,
            },
          },
        },
      });
    });

    return {
      url: sandboxUrl,
      title: "Fragment",
      files,
      summary,
    };
  }
);
