export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export const notFound = () => new ApiError(404, 'NOT_FOUND', 'Work order not found.');
export const conflict = (code: string, message: string) => new ApiError(409, code, message);
