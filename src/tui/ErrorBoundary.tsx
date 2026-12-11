import React from "react";
import { Box, Text } from "ink";

interface ErrorBoundaryProps {
  label?: string;
  fallback?: React.ReactNode;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

/**
 * Resilient Ink ErrorBoundary so malformed markdown, diffs, or tool payloads
 * can never crash the interactive terminal session.
 */
export class TuiErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, errorMessage: "" };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || String(error),
    };
  }

  componentDidCatch(_error: Error): void {
    // Error captured and displayed cleanly in fallback UI
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      if (this.props.fallback) return this.props.fallback;
      return (
        <Box
          borderStyle="single"
          borderColor="red"
          paddingX={1}
          flexDirection="column"
        >
          <Text color="red" bold>
            ✗ Render error{this.props.label ? ` in ${this.props.label}` : ""}
          </Text>
          <Text dimColor>{this.state.errorMessage.slice(0, 200)}</Text>
        </Box>
      );
    }
    return this.props.children;
  }
}
