// Vite config that runs the opencode web app (packages/app) but redirects the bare root `/`
// straight into a new DeepAgent chat, so opening http://localhost:3002 lands in a chat.
//
//   bun --cwd packages/app run vite --config ../../compose/opencode-deepagent/vite.config.ts --port 3002 --host
import { fileURLToPath } from "node:url"
import path from "node:path"
import base from "../../packages/app/vite.config.ts"

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../packages/app")
const DIR = process.env.OPENCODE_DIRECTORY ?? "/tmp/opencode-chat"
const B64 = Buffer.from(DIR).toString("base64")

export default {
  ...base,
  root: APP_ROOT,
  plugins: [
    ...((base as any).plugins ?? []),
    {
      name: "deepagent-root-redirect",
      configureServer(server: any) {
        server.middlewares.use((req: any, res: any, next: any) => {
          const url = (req.url ?? "").split("?")[0]
          if (url === "/" || url === "/index.html") {
            res.statusCode = 302
            res.setHeader("Location", `/${B64}/session`)
            res.end()
            return
          }
          next()
        })
      },
    },
  ],
}
