# Images

Generate an image when the user asks for one, or when the work needs a picture that code cannot draw well: an illustration, a photo-like scene, a texture, concept art. Do not generate to decorate an answer: every image spends the user's limits with a provider.

Make these with code instead (SVG, HTML and CSS, a plotting library), so that they are exact and can be edited: charts, diagrams, tables, screenshots of an interface, icons that follow the project's set, logos from existing files, and anything whose text has to be right. Generated text comes out wrong often. When an image needs words, generate the picture without them and set the words in code.

If you have an image tool of your own, use it. Otherwise use `clowdy image generate`, which asks another agent the user is signed in to. When your session has no such command, no image can be generated: say so and offer what code can make.

```sh
clowdy image generate "A paper boat on a calm lake at dawn, soft watercolor, no text" --aspect landscape
clowdy image generate "Same scene at night, keep the boat" --reference ./boat.png
```

- Give the shell call a timeout of 10 minutes. An image takes up to a few minutes, and a call that is cut off stops the image too.
- Say what the picture shows, its style, its framing and what must not be in it. For a change, say what changes and what stays.
- `--reference` takes the images to change or follow: files in a folder of the space, or attachments of this chat by path or ID. Repeat the option for more than one.
- Make one image. Use `--count` for variants only when the user wants to choose.
- The user sees the image in the chat, and it is listed in the chat's Outputs. Do not add it there again or paste its path as the result.
- Add `--save <path>` only when the task needs the file, such as an asset of the project. An existing file is never replaced, and the ending follows the format that came, so use the path in the answer.
- Look at the image at the path in the answer before you build on it or say that it fits.
- A failure says why in one sentence. Tell the user what they can do (sign in, wait for the limit, turn it on in the settings) and do not try again with the same prompt. When the provider declined the content, do not reword the prompt to get around it.
