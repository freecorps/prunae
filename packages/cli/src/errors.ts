/** A problem to tell the person about. Every one ends with exit code 2. */
export class CliError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}
