import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DocumentUploader } from '../../client/src/components/DocumentUploader';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const mockToast = vi.fn();
vi.mock('@/hooks/use-toast', () => ({
  useToast: () => ({
    toast: mockToast,
  }),
}));

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function resolveUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

describe('DocumentUploader', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    mockToast.mockClear();
    document.cookie = 'csrf-token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const renderComponent = (props = {}) => {
    return render(
      <QueryClientProvider client={queryClient}>
        <DocumentUploader {...props} />
      </QueryClientProvider>
    );
  };

  it('renders correctly', () => {
    renderComponent();
    expect(screen.getByText('Upload Company Documents')).toBeTruthy();
    expect(screen.getByText(/Drag & drop/)).toBeTruthy();
  });

  it('handles file drop (simulation)', async () => {
    const { container } = renderComponent();

    // Find the hidden input
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input).toBeTruthy();

    const file = new File(['dummy content'], 'test.pdf', { type: 'application/pdf' });

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(screen.getByText('test.pdf')).toBeTruthy();
    });
  });

  it('uploads files via apiRequest with CSRF token and FormData', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = resolveUrl(input);
      if (url.includes('/api/csrf-token')) {
        return jsonResponse({ csrfToken: 'csrf-upload-token' });
      }
      if (url.includes('/api/documents/upload-and-extract')) {
        expect(init?.method).toBe('POST');
        expect(init?.body).toBeInstanceOf(FormData);
        const headers = init?.headers as Record<string, string>;
        expect(headers['X-CSRF-Token']).toBe('csrf-upload-token');
        return jsonResponse({
          extractedData: [{ filename: 'test.pdf', companyName: 'Test Corp' }],
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const onUploadComplete = vi.fn();
    const { container } = renderComponent({ onUploadComplete });
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;

    const file = new File(['content'], 'test.pdf', { type: 'application/pdf' });

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => screen.getByText('test.pdf'));

    const uploadBtn = screen.getByText('Upload & Extract Data');
    fireEvent.click(uploadBtn);

    await waitFor(() => {
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Upload Complete' })
      );
    });

    expect(onUploadComplete).toHaveBeenCalledWith([
      { filename: 'test.pdf', companyName: 'Test Corp' },
    ]);
  });
});
