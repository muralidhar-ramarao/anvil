import AppKit
import SwiftUI

// MARK: - Native macOS Typography Tokens (SF Pro + Tabular Numerals + SF Mono for Code Only)

enum AnvilFont {
    static let prose: Font = .system(size: 14, weight: .regular, design: .default)
    static let proseMedium: Font = .system(size: 14, weight: .medium, design: .default)
    static let proseLineSpacing: CGFloat = 4

    static let composerNSFont: NSFont = .systemFont(ofSize: 14, weight: .regular)

    static let sessionHeaderTitle: Font = .system(size: 13.5, weight: .semibold, design: .default)
    static let panelTitle: Font = .system(size: 12.5, weight: .semibold, design: .default)
    static let sectionHeader: Font = .system(size: 11, weight: .semibold, design: .default)
    static let bodyUI: Font = .system(size: 13, weight: .regular, design: .default)
    static let bodyUIMedium: Font = .system(size: 13, weight: .medium, design: .default)
    static let secondaryUI: Font = .system(size: 12, weight: .regular, design: .default)
    static let secondaryUIMedium: Font = .system(size: 12, weight: .medium, design: .default)
    static let captionUI: Font = .system(size: 11, weight: .regular, design: .default)
    static let captionUIMedium: Font = .system(size: 11, weight: .medium, design: .default)
    static let badge: Font = .system(size: 10, weight: .semibold, design: .default)

    static let tabularCaption: Font = .system(size: 11, weight: .regular, design: .default).monospacedDigit()
    static let tabularSmall: Font = .system(size: 10.5, weight: .medium, design: .default).monospacedDigit()

    // Reserved strictly for actual code blocks, diffs, bash commands, and terminal
    static let code: Font = .system(size: 12.5, weight: .regular, design: .monospaced)
    static let codeSmall: Font = .system(size: 11.5, weight: .regular, design: .monospaced)
    static let codeHeader: Font = .system(size: 10.5, weight: .semibold, design: .monospaced)
}

// MARK: - Layout Metrics & Clamping

enum AnvilLayoutMetrics {
    static let panelCornerRadius: CGFloat = 14
    static let outerPadding: CGFloat = 10
    static let segmentGap: CGFloat = 8
    static let topBarHeight: CGFloat = 40

    static let minLeftWidth: CGFloat = 310
    static let maxLeftWidth: CGFloat = 540
    static let defaultLeftWidth: CGFloat = 390

    static let minProjectsSubWidth: CGFloat = 126
    static let maxProjectsSubWidth: CGFloat = 210
    static let defaultProjectsSubWidth: CGFloat = 154

    static let minCenterWidth: CGFloat = 420

    static let minRightWidth: CGFloat = 270
    static let maxRightWidth: CGFloat = 560
    static let defaultRightWidth: CGFloat = 340

    static let minChatHeight: CGFloat = 220
    static let minTerminalHeight: CGFloat = 140
    static let defaultTerminalRatio: CGFloat = 0.34

    static func clampLeftWidth(_ proposed: CGFloat, windowWidth: CGFloat, rightWidth: CGFloat) -> CGFloat {
        let maxAvailable = max(minLeftWidth, windowWidth - rightWidth - minCenterWidth - (outerPadding * 2) - (segmentGap * 2))
        let upper = min(maxLeftWidth, maxAvailable)
        return min(max(proposed, minLeftWidth), upper)
    }

    static func clampProjectsSubWidth(_ proposed: CGFloat, totalLeftWidth: CGFloat) -> CGFloat {
        let minSessionsSubWidth: CGFloat = 165
        let upper = min(maxProjectsSubWidth, max(minProjectsSubWidth, totalLeftWidth - minSessionsSubWidth))
        return min(max(proposed, minProjectsSubWidth), upper)
    }

    static func clampRightWidth(_ proposed: CGFloat, windowWidth: CGFloat, leftWidth: CGFloat) -> CGFloat {
        let maxAvailable = max(minRightWidth, windowWidth - leftWidth - minCenterWidth - (outerPadding * 2) - (segmentGap * 2))
        let upper = min(maxRightWidth, maxAvailable)
        return min(max(proposed, minRightWidth), upper)
    }

    static func clampTerminalHeight(_ proposed: CGFloat, totalCenterHeight: CGFloat) -> CGFloat {
        let maxAvailable = max(minTerminalHeight, totalCenterHeight - minChatHeight)
        return min(max(proposed, minTerminalHeight), maxAvailable)
    }
}

// MARK: - Liquid Glass Window Backdrop & Floating Surfaces

struct AnvilWindowBackdrop: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        ZStack {
            if reduceTransparency {
                Color(nsColor: .windowBackgroundColor)
            } else {
                // Soft ambient macOS canvas behind floating Liquid Glass segments
                LinearGradient(
                    colors: colorScheme == .dark
                        ? [
                            Color(red: 0.08, green: 0.09, blue: 0.12),
                            Color(red: 0.06, green: 0.07, blue: 0.10),
                            Color(red: 0.08, green: 0.08, blue: 0.11),
                        ]
                        : [
                            Color(red: 0.91, green: 0.93, blue: 0.97),
                            Color(red: 0.94, green: 0.95, blue: 0.98),
                            Color(red: 0.90, green: 0.92, blue: 0.96),
                        ],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )

                RadialGradient(
                    colors: [
                        Color.accentColor.opacity(colorScheme == .dark ? 0.10 : 0.08),
                        Color.clear,
                    ],
                    center: .top,
                    startRadius: 20,
                    endRadius: 560
                )
            }
        }
        .ignoresSafeArea()
    }
}

/// Floating bordered Liquid Glass segment used for Glass Left, Glass Center, and Glass Right.
struct AnvilGlassSegment<Content: View>: View {
    var cornerRadius: CGFloat = AnvilLayoutMetrics.panelCornerRadius
    var elevated: Bool = false
    @ViewBuilder let content: () -> Content

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    private var strokeGradient: LinearGradient {
        LinearGradient(
            colors: colorScheme == .dark
                ? [
                    Color.white.opacity(elevated ? 0.24 : 0.18),
                    Color.white.opacity(0.06),
                    Color.white.opacity(0.11),
                ]
                : [
                    Color.white.opacity(0.92),
                    Color.black.opacity(0.07),
                    Color.white.opacity(0.55),
                ],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
        )
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        content()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background {
                segmentBackground(shape: shape)
            }
            .clipShape(shape)
            .overlay(
                shape.strokeBorder(strokeGradient, lineWidth: 1)
            )
            .shadow(
                color: Color.black.opacity(colorScheme == .dark ? 0.30 : 0.07),
                radius: elevated ? 16 : 10,
                x: 0,
                y: elevated ? 6 : 3
            )
    }

    @ViewBuilder
    private func segmentBackground(shape: RoundedRectangle) -> some View {
        if reduceTransparency {
            shape.fill(Color(nsColor: .controlBackgroundColor))
        } else if #available(macOS 26.0, *) {
            shape
                .fill(
                    colorScheme == .dark
                        ? Color.white.opacity(elevated ? 0.045 : 0.03)
                        : Color.white.opacity(elevated ? 0.56 : 0.46)
                )
                .glassEffect(.regular, in: shape)
        } else {
            ZStack {
                shape.fill(.regularMaterial)
                shape.fill(
                    colorScheme == .dark
                        ? Color.white.opacity(elevated ? 0.04 : 0.025)
                        : Color.white.opacity(elevated ? 0.50 : 0.38)
                )
            }
        }
    }
}

/// Pill-shaped Liquid Glass chrome element for top navigation controls and the centered search field.
struct AnvilGlassPill<Content: View>: View {
    var interactive: Bool = false
    var highlighted: Bool = false
    @ViewBuilder let content: () -> Content

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        let shape = Capsule(style: .continuous)
        content()
            .background {
                pillBackground(shape: shape)
            }
            .clipShape(shape)
            .overlay(
                shape.strokeBorder(
                    highlighted
                        ? Color.accentColor.opacity(0.45)
                        : (colorScheme == .dark ? Color.white.opacity(0.16) : Color.white.opacity(0.85)),
                    lineWidth: 0.9
                )
            )
            .shadow(
                color: Color.black.opacity(colorScheme == .dark ? 0.22 : 0.06),
                radius: 6,
                x: 0,
                y: 2
            )
    }

    @ViewBuilder
    private func pillBackground(shape: Capsule) -> some View {
        if reduceTransparency {
            shape.fill(Color(nsColor: .controlBackgroundColor))
        } else if #available(macOS 26.0, *) {
            if interactive {
                shape
                    .fill(colorScheme == .dark ? Color.white.opacity(0.04) : Color.white.opacity(0.42))
                    .glassEffect(.regular.interactive(), in: shape)
            } else {
                shape
                    .fill(colorScheme == .dark ? Color.white.opacity(0.04) : Color.white.opacity(0.42))
                    .glassEffect(.regular, in: shape)
            }
        } else {
            ZStack {
                shape.fill(.ultraThinMaterial)
                shape.fill(
                    colorScheme == .dark
                        ? Color.white.opacity(0.05)
                        : Color.white.opacity(0.46)
                )
            }
        }
    }
}

/// Subtle inner Liquid Glass card surface used inside Settings panels and popovers.
struct AnvilGlassCardModifier: ViewModifier {
    var cornerRadius: CGFloat = 12
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        content
            .background {
                if reduceTransparency {
                    shape.fill(Color(nsColor: .controlBackgroundColor))
                } else {
                    shape.fill(
                        colorScheme == .dark
                            ? Color.white.opacity(0.045)
                            : Color.white.opacity(0.55)
                    )
                }
            }
            .clipShape(shape)
            .overlay(
                shape.strokeBorder(
                    LinearGradient(
                        colors: colorScheme == .dark
                            ? [Color.white.opacity(0.14), Color.white.opacity(0.05)]
                            : [Color.white.opacity(0.85), Color.black.opacity(0.07)],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    ),
                    lineWidth: 0.85
                )
            )
    }
}

extension View {
    func anvilGlassCard(cornerRadius: CGFloat = 12) -> some View {
        modifier(AnvilGlassCardModifier(cornerRadius: cornerRadius))
    }
}

/// Interactive horizontal pane resize handle placed between floating glass segments.
struct GlassPaneResizeHandle: View {
    let onDragChanged: (CGFloat) -> Void
    let onDragEnded: () -> Void
    var onDoubleClick: (() -> Void)? = nil

    @State private var isHovering: Bool = false
    @State private var isDragging: Bool = false

    var body: some View {
        ZStack {
            Color.clear
                .frame(width: AnvilLayoutMetrics.segmentGap)
                .contentShape(Rectangle())

            Capsule()
                .fill(
                    isDragging
                        ? Color.accentColor.opacity(0.75)
                        : (isHovering ? Color.secondary.opacity(0.42) : Color.clear)
                )
                .frame(width: 3, height: isDragging ? 48 : 34)
                .animation(.easeInOut(duration: 0.14), value: isHovering)
                .animation(.easeInOut(duration: 0.14), value: isDragging)
        }
        .onHover { hovering in
            isHovering = hovering
            if hovering {
                NSCursor.resizeLeftRight.push()
            } else if !isDragging {
                NSCursor.pop()
            }
        }
        .gesture(
            DragGesture(minimumDistance: 1, coordinateSpace: .global)
                .onChanged { value in
                    if !isDragging {
                        isDragging = true
                    }
                    onDragChanged(value.translation.width)
                }
                .onEnded { _ in
                    isDragging = false
                    if !isHovering {
                        NSCursor.pop()
                    }
                    onDragEnded()
                }
        )
        .onTapGesture(count: 2) {
            onDoubleClick?()
        }
    }
}

/// Interactive horizontal split divider placed between Chat (top) and Terminal (bottom) inside Glass Center.
struct GlassHorizontalSplitHandle: View {
    let onDragChanged: (CGFloat) -> Void
    let onDragEnded: () -> Void
    var onDoubleClick: (() -> Void)? = nil

    @State private var isHovering: Bool = false
    @State private var isDragging: Bool = false

    var body: some View {
        ZStack {
            Rectangle()
                .fill(Color.primary.opacity(isDragging ? 0.14 : (isHovering ? 0.10 : 0.06)))
                .frame(height: 1)

            Capsule()
                .fill(
                    isDragging
                        ? Color.accentColor.opacity(0.85)
                        : (isHovering ? Color.secondary.opacity(0.55) : Color.secondary.opacity(0.24))
                )
                .frame(width: isDragging ? 48 : 34, height: 3)
                .animation(.easeInOut(duration: 0.14), value: isHovering)
                .animation(.easeInOut(duration: 0.14), value: isDragging)
        }
        .frame(height: 9)
        .frame(maxWidth: .infinity)
        .contentShape(Rectangle())
        .onHover { hovering in
            isHovering = hovering
            if hovering {
                NSCursor.resizeUpDown.push()
            } else if !isDragging {
                NSCursor.pop()
            }
        }
        .gesture(
            DragGesture(minimumDistance: 1, coordinateSpace: .global)
                .onChanged { value in
                    if !isDragging {
                        isDragging = true
                    }
                    onDragChanged(value.translation.height)
                }
                .onEnded { _ in
                    isDragging = false
                    if !isHovering {
                        NSCursor.pop()
                    }
                    onDragEnded()
                }
        )
        .onTapGesture(count: 2) {
            onDoubleClick?()
        }
        .help("Drag to resize terminal • Double-click to reset split")
    }
}

// MARK: - Animated Emptying & Auto-Flipping Glass Hourglass (Session Working Indicator)

struct WorkingHourglassPhase: Equatable {
    /// 0.0 = top bulb full, 1.0 = top bulb empty / bottom bulb full
    let sandProgress: Double
    /// 0° during draining, smoothly eases 0° → 180° during auto-flip
    let rotationDegrees: Double
    /// Opacity of the falling central grain stream (active while draining, 0 while flipping)
    let streamOpacity: Double

    static let cycleDuration: TimeInterval = 2.8
    static let drainFraction: Double = 0.78

    static func evaluate(cycleProgress raw: Double) -> WorkingHourglassPhase {
        let p = raw.truncatingRemainder(dividingBy: 1.0)
        let normalized = p < 0 ? p + 1.0 : p

        if normalized < drainFraction {
            let drain = normalized / drainFraction
            // Gentle fade-in and fade-out of the central sand stream at start/end of drain
            let fadeIn = min(1.0, drain / 0.08)
            let fadeOut = min(1.0, (1.0 - drain) / 0.08)
            return WorkingHourglassPhase(
                sandProgress: drain,
                rotationDegrees: 0,
                streamOpacity: max(0.0, min(1.0, min(fadeIn, fadeOut)))
            )
        } else {
            let flipT = (normalized - drainFraction) / (1.0 - drainFraction)
            // Smooth cubic ease-in-out for a crisp mechanical 180° glass flip
            let eased = flipT < 0.5
                ? 4.0 * flipT * flipT * flipT
                : 1.0 - pow(-2.0 * flipT + 2.0, 3.0) / 2.0
            return WorkingHourglassPhase(
                sandProgress: 1.0,
                rotationDegrees: eased * 180.0,
                streamOpacity: 0.0
            )
        }
    }
}

struct WorkingHourglassView: View {
    var size: CGFloat = 16
    var sandColor: Color = Color.accentColor
    var frameColor: Color = Color.secondary

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if reduceMotion {
            Image(systemName: "hourglass")
                .font(.system(size: size * 0.82, weight: .medium))
                .foregroundStyle(sandColor)
                .frame(width: size, height: size)
                .accessibilityLabel("Session working")
        } else {
            TimelineView(.animation(minimumInterval: 1.0 / 30.0)) { timeline in
                let elapsed = timeline.date.timeIntervalSinceReferenceDate
                let cycle = elapsed / WorkingHourglassPhase.cycleDuration
                let phase = WorkingHourglassPhase.evaluate(cycleProgress: cycle)

                Canvas { context, canvasSize in
                    let w = canvasSize.width
                    let h = canvasSize.height
                    let padX = w * 0.16
                    let padY = h * 0.10
                    let left = padX
                    let right = w - padX
                    let top = padY
                    let bottom = h - padY
                    let midX = w * 0.5
                    let midY = h * 0.5
                    let neckHalf: CGFloat = max(0.9, w * 0.065)
                    let bulbHalfH = (bottom - top) * 0.5

                    // Glass top & bottom caps
                    var caps = Path()
                    caps.move(to: CGPoint(x: left - w * 0.05, y: top))
                    caps.addLine(to: CGPoint(x: right + w * 0.05, y: top))
                    caps.move(to: CGPoint(x: left - w * 0.05, y: bottom))
                    caps.addLine(to: CGPoint(x: right + w * 0.05, y: bottom))
                    context.stroke(
                        caps,
                        with: .color(frameColor.opacity(0.85)),
                        style: StrokeStyle(lineWidth: max(1.25, w * 0.085), lineCap: .round)
                    )

                    // Top bulb inner triangle clip
                    var topBulb = Path()
                    topBulb.move(to: CGPoint(x: left + 1.0, y: top + 1.0))
                    topBulb.addLine(to: CGPoint(x: right - 1.0, y: top + 1.0))
                    topBulb.addLine(to: CGPoint(x: midX + neckHalf * 0.6, y: midY - 0.5))
                    topBulb.addLine(to: CGPoint(x: midX - neckHalf * 0.6, y: midY - 0.5))
                    topBulb.closeSubpath()

                    // Bottom bulb inner triangle clip
                    var bottomBulb = Path()
                    bottomBulb.move(to: CGPoint(x: midX - neckHalf * 0.6, y: midY + 0.5))
                    bottomBulb.addLine(to: CGPoint(x: midX + neckHalf * 0.6, y: midY + 0.5))
                    bottomBulb.addLine(to: CGPoint(x: right - 1.0, y: bottom - 1.0))
                    bottomBulb.addLine(to: CGPoint(x: left + 1.0, y: bottom - 1.0))
                    bottomBulb.closeSubpath()

                    // Sand remaining in top bulb (drains from top edge downward)
                    let topFillFraction = max(0.0, 1.0 - phase.sandProgress)
                    if topFillFraction > 0.01 {
                        let sandTopY = midY - (bulbHalfH - 1.5) * CGFloat(sqrt(topFillFraction))
                        context.drawLayer { layer in
                            layer.clip(to: topBulb)
                            let rect = CGRect(x: left, y: sandTopY, width: right - left, height: midY - sandTopY)
                            layer.fill(Path(rect), with: .color(sandColor.opacity(0.92)))
                        }
                    }

                    // Sand accumulating in bottom bulb (mound rising from bottom)
                    let bottomFillFraction = phase.sandProgress
                    if bottomFillFraction > 0.01 {
                        let pileHeight = (bulbHalfH - 1.8) * CGFloat(sqrt(bottomFillFraction))
                        let apexY = (bottom - 1.0) - pileHeight
                        let sideY = (bottom - 1.0) - pileHeight * 0.55
                        context.drawLayer { layer in
                            layer.clip(to: bottomBulb)
                            var mound = Path()
                            mound.move(to: CGPoint(x: left, y: bottom))
                            mound.addLine(to: CGPoint(x: left, y: sideY))
                            mound.addQuadCurve(
                                to: CGPoint(x: right, y: sideY),
                                control: CGPoint(x: midX, y: max(midY + 0.8, apexY - 1.0))
                            )
                            mound.addLine(to: CGPoint(x: right, y: bottom))
                            mound.closeSubpath()
                            layer.fill(mound, with: .color(sandColor.opacity(0.95)))
                        }
                    }

                    // Falling fine sand stream through neck
                    if phase.streamOpacity > 0.02 {
                        let streamBottomY = (bottom - 1.0) - (bulbHalfH - 1.8) * CGFloat(sqrt(max(0.0, bottomFillFraction))) * 0.85
                        var stream = Path()
                        stream.move(to: CGPoint(x: midX, y: midY - 0.5))
                        stream.addLine(to: CGPoint(x: midX, y: max(midY + 1.0, streamBottomY)))
                        context.stroke(
                            stream,
                            with: .color(sandColor.opacity(0.85 * phase.streamOpacity)),
                            style: StrokeStyle(lineWidth: max(0.9, w * 0.06), lineCap: .round)
                        )
                    }

                    // Hourglass glass outline
                    var outline = Path()
                    outline.move(to: CGPoint(x: left, y: top))
                    outline.addLine(to: CGPoint(x: right, y: top))
                    outline.addCurve(
                        to: CGPoint(x: midX + neckHalf, y: midY),
                        control1: CGPoint(x: right, y: top + bulbHalfH * 0.55),
                        control2: CGPoint(x: midX + neckHalf, y: midY - bulbHalfH * 0.15)
                    )
                    outline.addCurve(
                        to: CGPoint(x: right, y: bottom),
                        control1: CGPoint(x: midX + neckHalf, y: midY + bulbHalfH * 0.15),
                        control2: CGPoint(x: right, y: bottom - bulbHalfH * 0.55)
                    )
                    outline.addLine(to: CGPoint(x: left, y: bottom))
                    outline.addCurve(
                        to: CGPoint(x: midX - neckHalf, y: midY),
                        control1: CGPoint(x: left, y: bottom - bulbHalfH * 0.55),
                        control2: CGPoint(x: midX - neckHalf, y: midY + bulbHalfH * 0.15)
                    )
                    outline.addCurve(
                        to: CGPoint(x: left, y: top),
                        control1: CGPoint(x: midX - neckHalf, y: midY - bulbHalfH * 0.15),
                        control2: CGPoint(x: left, y: top + bulbHalfH * 0.55)
                    )
                    context.stroke(
                        outline,
                        with: .color(frameColor.opacity(0.75)),
                        style: StrokeStyle(lineWidth: max(1.0, w * 0.068), lineJoin: .round)
                    )
                }
                .frame(width: size, height: size)
                .rotationEffect(.degrees(phase.rotationDegrees))
            }
            .accessibilityLabel("Session working")
        }
    }
}
