import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { TextGenerationError } from "@t3tools/contracts/git";
import type * as Effect from "effect/Effect";

/**
 * Work a model on the user's own machines may do with files a hosted model must not read.
 * A provider offers this only when it can contain the run: no network beyond the model itself.
 */
export interface ProviderPrivateTasks {
  /** The loopback address the model answers from, or undefined when it is not one. */
  readonly endpoint: (model: string) => Effect.Effect<string | undefined>;
  readonly run: (input: {
    /** The project folder. The run may read it, but writes only to `runDir`. */
    readonly cwd: string;
    /** An existing owner-only folder for scratch files. Keep it short: tools put sockets in it. */
    readonly runDir: string;
    /** The run refuses to start when the model no longer answers from this address. */
    readonly endpoint: string;
    readonly prompt: string;
    readonly modelSelection: ModelSelection;
    /** Returns a correction to send back to the model, or undefined to accept the reply. */
    readonly review: (reply: string, observed: string) => string | undefined;
  }) => Effect.Effect<
    {
      readonly reply: string;
      /** Everything the tools showed the model. Never send this to another participant. */
      readonly observed: string;
    },
    TextGenerationError
  >;
}
