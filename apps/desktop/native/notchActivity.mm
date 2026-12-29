// Native macOS notch island overlay (`notch-activity.node`): left wing (Clowdy mark) + right wing (indicators),
// drawn continuously across the hardware notch so its edges never show a seam, plus animated notification banners.
// Uses public AppKit APIs only (`NSScreen.safeAreaInsets`, `auxiliaryTopLeftArea`, `auxiliaryTopRightArea`,
// non-activating `NSPanel`, `NSMenu.menuBarVisible`). Builds on macOS 12+ (minimum target 12.0).
#import <AppKit/AppKit.h>
#include <node_api.h>

static constexpr CGFloat kContinuousExtent = 1.5286648;
static constexpr CGFloat kWingOuterPad = 8.0;
static constexpr CGFloat kWingNotchGap = 1.0;
static constexpr CGFloat kMarkHeight = 13.0;
static constexpr CGFloat kMarkBoxX = 221.867;
static constexpr CGFloat kMarkBoxY = 235.52;
static constexpr CGFloat kMarkBoxW = 532.48;
static constexpr CGFloat kMarkBoxH = 552.96;
static constexpr CGFloat kItemGap = 8.0;
static constexpr CGFloat kDotSize = 8.0;
static constexpr CGFloat kCountdownSize = 10.0;
static constexpr CGFloat kDotTextGap = 4.0;
static constexpr CGFloat kPenSize = 11.0;

static constexpr CGFloat kExpandedSideExtend = 86.0;
static constexpr CGFloat kExpandedMinWidth = 348.0;
static constexpr CGFloat kExpandedExtraHeight = 52.0;
static constexpr CGFloat kExpandedBottomRadius = 20.0;
static constexpr NSTimeInterval kExpandDuration = 0.28;
static constexpr NSTimeInterval kCollapseDuration = 0.22;
static constexpr NSTimeInterval kAutoDismissSeconds = 5.0;
static constexpr NSTimeInterval kHoverExitDismissSeconds = 2.0;

static CGFloat notchEarRadius(CGFloat height) {
    return MIN(8.0, MAX(4.0, round(height * 0.19)));
}

static CGFloat notchEarWidth(CGFloat height) {
    return ceil(notchEarRadius(height) * kContinuousExtent);
}

static CGFloat notchBottomRadius(CGFloat height, CGFloat maxRadius) {
    return MIN(maxRadius, MAX(6.0, round(height * 0.34)));
}

static CGFloat easeOutCubic(CGFloat t) {
    CGFloat inv = 1.0 - t;
    return 1.0 - inv * inv * inv;
}

typedef NS_ENUM(NSInteger, ClowdyIndicatorKind) {
    ClowdyIndicatorDrafts = 0,
    ClowdyIndicatorUnread = 1,
    ClowdyIndicatorAttention = 2,
    ClowdyIndicatorWorking = 3,
};

typedef NS_ENUM(NSInteger, ClowdyNotificationKind) {
    ClowdyNotificationCompletion = 0,
    ClowdyNotificationAttention = 1,
    ClowdyNotificationFailure = 2,
};

struct ClowdyCountdown {
    double from = 0;
    double at = 0;

    CGFloat share() const {
        if (at <= from) return 0.0;
        return MAX(0.0, MIN(1.0, (at - NSDate.date.timeIntervalSince1970 * 1000.0) / (at - from)));
    }
};

@interface ClowdyIndicatorItem : NSObject
@property(nonatomic) ClowdyIndicatorKind kind;
@property(nonatomic, copy) NSString *text;
@property(nonatomic) ClowdyCountdown countdown;
@end

@implementation ClowdyIndicatorItem
@end

@interface ClowdyNotchNotification : NSObject
@property(nonatomic) ClowdyNotificationKind kind;
@property(nonatomic) ClowdyCountdown countdown;
@property(nonatomic, copy) NSString *title;
@property(nonatomic, copy) NSString *subtitle;
@property(nonatomic, copy) NSString *projectName;
@property(nonatomic) NSInteger projectHue;
@property(nonatomic) BOOL projectPersonal;
@property(nonatomic, strong) NSImage *projectIconImage;
@property(nonatomic, copy) NSString *projectId;
@property(nonatomic, copy) NSString *chatId;
@end

@implementation ClowdyNotchNotification
@end

@class ClowdyNotchController;

@interface ClowdyNotchWingView : NSView
@property(nonatomic, weak) ClowdyNotchController *controller;
@property(nonatomic, copy) NSArray<ClowdyIndicatorItem *> *items;
@property(nonatomic, strong) ClowdyNotchNotification *notification;
@property(nonatomic) CGFloat expandProgress;
@property(nonatomic) CGFloat compactHeight;
@property(nonatomic) CGFloat notchInsetLeft;
@property(nonatomic) CGFloat notchInsetRight;
@property(nonatomic) NSRect islandRect;
@property(nonatomic) NSRect trackedIslandRect;
@end

@interface ClowdyNotchController : NSObject
@property(nonatomic, strong) NSTimer *countdownTimer;
@property(nonatomic) napi_env env;
@property(nonatomic) napi_ref onClickRef;
@property(nonatomic) napi_ref onRightClickRef;
@property(nonatomic) napi_ref onNotificationClickRef;
@property(nonatomic) napi_ref onAvailabilityRef;
@property(nonatomic, strong) NSPanel *panel;
@property(nonatomic, strong) ClowdyNotchWingView *wingView;
@property(nonatomic) BOOL visibleRequested;
@property(nonatomic) BOOL lastAvailable;
@property(nonatomic) BOOL disposed;
@property(nonatomic) BOOL hovered;
@property(nonatomic) BOOL collapsing;
@property(nonatomic) BOOL notificationClicked;
@property(nonatomic) CGFloat notchMinX;
@property(nonatomic) CGFloat notchMaxX;
@property(nonatomic) CGFloat expandProgress;
@property(nonatomic) CGFloat animStartProgress;
@property(nonatomic) CGFloat animTargetProgress;
@property(nonatomic) NSTimeInterval animStartTime;
@property(nonatomic) NSTimeInterval animDuration;
@property(nonatomic, strong) ClowdyNotchNotification *activeNotification;
@property(nonatomic, strong) NSTimer *animTimer;
@property(nonatomic, strong) NSTimer *dismissTimer;
@property(nonatomic, strong) id screenObserver;
@property(nonatomic, strong) id spaceObserver;
@property(nonatomic, strong) id appObserver;
- (void)handleMouseClick:(BOOL)rightClick;
- (void)setHoverState:(BOOL)hovered;
@end

typedef NS_ENUM(NSInteger, ClowdyCutout) { ClowdyCutoutNone, ClowdyCutoutNotch, ClowdyCutoutIsland };

/// What the camera leaves out of the top edge. AppKit has no flag for a display with Apple's own Dynamic Island, so the
/// shape tells: a notch is about 185 x 32 pt, the island's camera pill about 59 x 40 pt (measured on Mac17,13).
static ClowdyCutout cutoutOfScreen(NSScreen *screen) {
    if (@available(macOS 12.0, *)) {
        CGFloat height = screen.safeAreaInsets.top;
        if (height <= 0 || screen.auxiliaryTopLeftArea.size.width <= 0 ||
            screen.auxiliaryTopRightArea.size.width <= 0) {
            return ClowdyCutoutNone;
        }
        CGFloat width = NSMinX(screen.auxiliaryTopRightArea) - NSMaxX(screen.auxiliaryTopLeftArea);
        if (width <= 0) return ClowdyCutoutNone;
        return width < height * 3.0 ? ClowdyCutoutIsland : ClowdyCutoutNotch;
    }
    return ClowdyCutoutNone;
}

static NSScreen *findScreenWithCutout(ClowdyCutout cutout) {
    for (NSScreen *screen in NSScreen.screens) {
        if (cutoutOfScreen(screen) == cutout) return screen;
    }
    return nil;
}

/// The system draws its island over any window, so a display that has one never gets our wing.
static NSScreen *findNotchedScreen(void) {
    return findScreenWithCutout(ClowdyCutoutNotch);
}

static NSColor *colorForIndicator(ClowdyIndicatorKind kind) {
    switch (kind) {
        case ClowdyIndicatorWorking:
            return [NSColor colorWithSRGBRed:0x5c / 255.0 green:0x9b / 255.0 blue:0x6c / 255.0 alpha:1.0];
        case ClowdyIndicatorUnread:
            return [NSColor colorWithSRGBRed:0xd9 / 255.0 green:0xa4 / 255.0 blue:0x41 / 255.0 alpha:1.0];
        case ClowdyIndicatorAttention:
            return [NSColor colorWithSRGBRed:0x8c / 255.0 green:0x8a / 255.0 blue:0xfa / 255.0 alpha:1.0];
        case ClowdyIndicatorDrafts:
            return [NSColor colorWithWhite:1.0 alpha:0.75];
    }
}

static NSColor *colorForNotification(ClowdyNotificationKind kind) {
    switch (kind) {
        case ClowdyNotificationCompletion:
            return [NSColor colorWithSRGBRed:0xd9 / 255.0 green:0xa4 / 255.0 blue:0x41 / 255.0 alpha:1.0];
        case ClowdyNotificationAttention:
            return [NSColor colorWithSRGBRed:0x8c / 255.0 green:0x8a / 255.0 blue:0xfa / 255.0 alpha:1.0];
        case ClowdyNotificationFailure:
            return [NSColor colorWithSRGBRed:0xe0 / 255.0 green:0x6c / 255.0 blue:0x55 / 255.0 alpha:1.0];
    }
}

static void drawStatusMark(NSPoint center, NSColor *tone, CGFloat alpha, ClowdyCountdown countdown) {
    CGFloat share = countdown.share();
    CGFloat radius = (share > 0.0 ? 4.0 : kDotSize) / 2.0;
    [[tone colorWithAlphaComponent:alpha] setFill];
    [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(center.x - radius, center.y - radius,
                                                        2.0 * radius, 2.0 * radius)] fill];
    if (share <= 0.0) return;

    CGFloat ringRadius = (kCountdownSize - 1.0) / 2.0;
    NSBezierPath *track = [NSBezierPath bezierPathWithOvalInRect:NSMakeRect(
        center.x - ringRadius, center.y - ringRadius, 2.0 * ringRadius, 2.0 * ringRadius)];
    track.lineWidth = 1.0;
    [[NSColor colorWithWhite:1.0 alpha:0.22 * alpha] setStroke];
    [track stroke];
    NSBezierPath *arc = [NSBezierPath bezierPath];
    [arc appendBezierPathWithArcWithCenter:center radius:ringRadius
                               startAngle:-90.0 endAngle:-90.0 + share * 360.0 clockwise:NO];
    arc.lineWidth = 1.0;
    [[tone colorWithAlphaComponent:alpha] setStroke];
    [arc stroke];
}

static CGFloat itemMarkSize(ClowdyIndicatorKind kind) {
    if (kind == ClowdyIndicatorDrafts) return kPenSize;
    return kind == ClowdyIndicatorAttention ? kCountdownSize : kDotSize;
}

static NSFont *counterFont(void) {
    return [NSFont monospacedDigitSystemFontOfSize:13.0 weight:NSFontWeightMedium];
}

static NSDictionary<NSAttributedStringKey, id> *counterAttributes(CGFloat alpha) {
    return @{
        NSFontAttributeName : counterFont(),
        NSForegroundColorAttributeName : [NSColor colorWithWhite:1.0 alpha:alpha],
    };
}

static CGFloat exactMarkWidth(void) {
    return kMarkBoxW * (kMarkHeight / kMarkBoxH);
}

static CGFloat leftWingContentWidth(void) {
    return kWingOuterPad + ceil(exactMarkWidth()) + kWingNotchGap;
}

static CGFloat rightItemsWidth(NSArray<ClowdyIndicatorItem *> *items) {
    if (items.count == 0) {
        return ceil([@"0" sizeWithAttributes:counterAttributes(0.55)].width);
    }
    NSDictionary<NSAttributedStringKey, id> *attrs = counterAttributes(0.95);
    CGFloat contentW = 0.0;
    for (NSUInteger i = 0; i < items.count; i++) {
        ClowdyIndicatorItem *item = items[i];
        contentW += itemMarkSize(item.kind) + kDotTextGap;
        contentW += ceil([item.text sizeWithAttributes:attrs].width);
        if (i + 1 < items.count) contentW += kItemGap;
    }
    return contentW;
}

static CGFloat rightWingContentWidth(NSArray<ClowdyIndicatorItem *> *items) {
    return kWingNotchGap + rightItemsWidth(items) + kWingOuterPad;
}

static NSInteger fallbackProjectHue(NSString *name) {
    NSString *trimmed = [name stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    uint32_t hash = 0;
    NSData *utf32 = [trimmed dataUsingEncoding:NSUTF32LittleEndianStringEncoding];
    const uint32_t *chars = (const uint32_t *)utf32.bytes;
    NSUInteger count = utf32.length / sizeof(uint32_t);
    for (NSUInteger i = 0; i < count; i++) {
        hash = hash * 31u + chars[i];
    }
    return (NSInteger)(hash % 360u);
}

static NSColor *colorFromHSL(CGFloat hueDeg, CGFloat sat, CGFloat light, CGFloat alpha) {
    CGFloat h = fmod(hueDeg, 360.0);
    if (h < 0.0) h += 360.0;
    CGFloat c = (1.0 - fabs(2.0 * light - 1.0)) * sat;
    CGFloat x = c * (1.0 - fabs(fmod(h / 60.0, 2.0) - 1.0));
    CGFloat m = light - c / 2.0;
    CGFloat r = 0.0, g = 0.0, b = 0.0;
    if (h < 60.0) { r = c; g = x; }
    else if (h < 120.0) { r = x; g = c; }
    else if (h < 180.0) { g = c; b = x; }
    else if (h < 240.0) { g = x; b = c; }
    else if (h < 300.0) { r = x; b = c; }
    else { r = c; b = x; }
    return [NSColor colorWithSRGBRed:r + m green:g + m blue:b + m alpha:alpha];
}

static void drawSpaceBadge(NSRect rect, ClowdyNotchNotification *note, CGFloat alpha) {
    if (alpha <= 0.01) return;
    if (note.projectIconImage) {
        [NSGraphicsContext saveGraphicsState];
        CGFloat radius = rect.size.width * 0.22;
        [[NSBezierPath bezierPathWithRoundedRect:rect xRadius:radius yRadius:radius] addClip];
        NSSize imgSize = note.projectIconImage.size;
        NSRect drawRect = rect;
        if (imgSize.width > 0.0 && imgSize.height > 0.0) {
            CGFloat scale = MIN(rect.size.width / imgSize.width, rect.size.height / imgSize.height);
            CGFloat dw = imgSize.width * scale;
            CGFloat dh = imgSize.height * scale;
            drawRect = NSMakeRect(NSMidX(rect) - dw / 2.0, NSMidY(rect) - dh / 2.0, dw, dh);
        }
        [note.projectIconImage drawInRect:drawRect
                                  fromRect:NSZeroRect
                                 operation:NSCompositingOperationSourceOver
                                  fraction:alpha
                            respectFlipped:YES
                                     hints:nil];
        [NSGraphicsContext restoreGraphicsState];
        return;
    }
    if (note.projectPersonal) {
        NSImage *home = [NSImage imageWithSystemSymbolName:@"house.fill" accessibilityDescription:nil];
        if (home) {
            NSImageSymbolConfiguration *cfg = [NSImageSymbolConfiguration configurationWithPointSize:11.0
                                                                                              weight:NSFontWeightSemibold];
            if (@available(macOS 12.0, *)) {
                cfg = [cfg configurationByApplyingConfiguration:
                               [NSImageSymbolConfiguration
                                   configurationWithHierarchicalColor:[NSColor colorWithWhite:1.0 alpha:0.82 * alpha]]];
            }
            home = [home imageWithSymbolConfiguration:cfg];
            NSSize iconSize = home.size;
            NSRect drawRect = rect;
            if (iconSize.width > 0.0 && iconSize.height > 0.0) {
                CGFloat scale = MIN(rect.size.width / iconSize.width, rect.size.height / iconSize.height);
                CGFloat dw = iconSize.width * scale;
                CGFloat dh = iconSize.height * scale;
                drawRect = NSMakeRect(NSMidX(rect) - dw / 2.0, NSMidY(rect) - dh / 2.0, dw, dh);
            }
            [home drawInRect:drawRect
                      fromRect:NSZeroRect
                     operation:NSCompositingOperationSourceOver
                      fraction:1.0
                respectFlipped:YES
                         hints:nil];
        }
        return;
    }
    CGFloat radius = rect.size.width * 0.22;
    NSInteger hue = note.projectHue >= 0 ? note.projectHue : fallbackProjectHue(note.projectName);
    NSBezierPath *bg = [NSBezierPath bezierPathWithRoundedRect:rect xRadius:radius yRadius:radius];
    [colorFromHSL((CGFloat)hue, 0.52, 0.78, alpha) setFill];
    [bg fill];

    NSString *trimmed = [note.projectName stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    NSString *initial = @"?";
    if (trimmed.length > 0) {
        NSRange firstRange = [trimmed rangeOfComposedCharacterSequenceAtIndex:0];
        initial = [[trimmed substringWithRange:firstRange] uppercaseStringWithLocale:NSLocale.currentLocale];
    }
    NSFont *font = [NSFont systemFontOfSize:9.5 weight:NSFontWeightBold];
    NSDictionary *attrs = @{
        NSFontAttributeName : font,
        NSForegroundColorAttributeName : [NSColor colorWithSRGBRed:0x26 / 255.0
                                                             green:0x21 / 255.0
                                                              blue:0x2a / 255.0
                                                             alpha:alpha],
    };
    NSSize textSize = [initial sizeWithAttributes:attrs];
    CGFloat textX = NSMidX(rect) - textSize.width / 2.0;
    CGFloat textY = NSMidY(rect) - (font.ascender - font.descender) / 2.0;
    [initial drawAtPoint:NSMakePoint(textX, textY) withAttributes:attrs];
}

static void drawClowdyMark(NSRect rect, CGFloat alpha) {
    if (alpha <= 0.01) return;
    CGFloat scale = MIN(rect.size.width / kMarkBoxW, rect.size.height / kMarkBoxH);
    CGFloat ox = NSMidX(rect) - (kMarkBoxX + kMarkBoxW / 2.0) * scale;
    CGFloat oy = NSMidY(rect) - (kMarkBoxY + kMarkBoxH / 2.0) * scale;
    auto pt = ^NSPoint(CGFloat x, CGFloat y) {
      return NSMakePoint(ox + x * scale, oy + y * scale);
    };

    NSBezierPath *cPath = [NSBezierPath bezierPath];
    [cPath moveToPoint:pt(221.867, 512)];
    [cPath curveToPoint:pt(293.473, 307.127) controlPoint1:pt(221.867, 430.238) controlPoint2:pt(242.344, 358.256)];
    [cPath curveToPoint:pt(498.347, 235.52) controlPoint1:pt(344.602, 255.998) controlPoint2:pt(416.584, 235.52)];
    [cPath lineToPoint:pt(696.32, 235.52)];
    [cPath curveToPoint:pt(754.347, 293.547) controlPoint1:pt(728.367, 235.52) controlPoint2:pt(754.347, 261.499)];
    [cPath curveToPoint:pt(696.32, 351.573) controlPoint1:pt(754.347, 325.594) controlPoint2:pt(728.367, 351.573)];
    [cPath lineToPoint:pt(498.347, 351.573)];
    [cPath curveToPoint:pt(375.54, 389.193) controlPoint1:pt(434.473, 351.573) controlPoint2:pt(397.229, 367.505)];
    [cPath curveToPoint:pt(337.92, 512) controlPoint1:pt(353.851, 410.882) controlPoint2:pt(337.92, 448.127)];
    [cPath curveToPoint:pt(375.54, 634.807) controlPoint1:pt(337.92, 575.873) controlPoint2:pt(353.851, 613.118)];
    [cPath curveToPoint:pt(498.347, 672.427) controlPoint1:pt(397.229, 656.495) controlPoint2:pt(434.473, 672.427)];
    [cPath lineToPoint:pt(696.32, 672.427)];
    [cPath curveToPoint:pt(754.347, 730.453) controlPoint1:pt(728.367, 672.427) controlPoint2:pt(754.347, 698.406)];
    [cPath curveToPoint:pt(696.32, 788.48) controlPoint1:pt(754.347, 762.501) controlPoint2:pt(728.367, 788.48)];
    [cPath lineToPoint:pt(498.347, 788.48)];
    [cPath curveToPoint:pt(293.473, 716.873) controlPoint1:pt(416.584, 788.48) controlPoint2:pt(344.602, 768.003)];
    [cPath curveToPoint:pt(221.867, 512) controlPoint1:pt(242.344, 665.744) controlPoint2:pt(221.867, 593.762)];
    [cPath closePath];
    [[NSColor colorWithWhite:1.0 alpha:alpha] setFill];
    [cPath fill];

    // Orange diamond accent matching `assets/icon-light.svg`.
    NSBezierPath *diamond = [NSBezierPath bezierPath];
    [diamond moveToPoint:pt(714.114, 483.037)];
    [diamond lineToPoint:pt(670.67, 439.592)];
    [diamond curveToPoint:pt(612.743, 439.592)
            controlPoint1:pt(654.674, 423.596)
            controlPoint2:pt(628.739, 423.596)];
    [diamond lineToPoint:pt(569.299, 483.037)];
    [diamond curveToPoint:pt(569.299, 540.963)
            controlPoint1:pt(553.303, 499.033)
            controlPoint2:pt(553.303, 524.967)];
    [diamond lineToPoint:pt(612.743, 584.408)];
    [diamond curveToPoint:pt(670.67, 584.408)
            controlPoint1:pt(628.739, 600.404)
            controlPoint2:pt(654.674, 600.404)];
    [diamond lineToPoint:pt(714.114, 540.963)];
    [diamond curveToPoint:pt(714.114, 483.037)
            controlPoint1:pt(730.11, 524.967)
            controlPoint2:pt(730.11, 499.033)];
    [diamond closePath];
    [[NSColor colorWithSRGBRed:0xd9 / 255.0 green:0x73 / 255.0 blue:0x48 / 255.0 alpha:alpha] setFill];
    [diamond fill];
}

@implementation ClowdyNotchWingView
- (BOOL)isFlipped {
    return YES;
}
- (BOOL)acceptsFirstMouse:(NSEvent *)event {
    return YES;
}
- (NSAccessibilityRole)accessibilityRole {
    return NSAccessibilityButtonRole;
}
- (NSString *)accessibilityLabel {
    return @"Clowdy activity";
}
- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    for (NSTrackingArea *area in [self.trackingAreas copy]) {
        [self removeTrackingArea:area];
    }
    NSRect trackRect = NSIsEmptyRect(self.islandRect) ? self.bounds : self.islandRect;
    self.trackedIslandRect = trackRect;
    NSTrackingArea *tracking = [[NSTrackingArea alloc]
        initWithRect:trackRect
             options:(NSTrackingMouseEnteredAndExited | NSTrackingActiveAlways)
               owner:self
            userInfo:nil];
    [self addTrackingArea:tracking];
}
- (void)mouseEntered:(NSEvent *)event {
    [self.controller setHoverState:YES];
}
- (void)mouseExited:(NSEvent *)event {
    [self.controller setHoverState:NO];
}
- (NSBezierPath *)islandPathForSize:(NSSize)size {
    CGFloat w = size.width;
    CGFloat h = size.height;
    CGFloat topH = self.compactHeight > 0.0 ? self.compactHeight : h;
    CGFloat earW = MIN(notchEarWidth(topH), w / 3.0);
    CGFloat xl = earW;
    CGFloat xr = w - earW;
    CGFloat maxBr = MAX(0.0, MIN((xr - xl) / (2.0 * kContinuousExtent), (h - earW) / kContinuousExtent));
    CGFloat baseBr = notchBottomRadius(topH, maxBr);
    CGFloat expandedBr = MIN(maxBr, kExpandedBottomRadius);
    CGFloat br = baseBr + (expandedBr - baseBr) * self.expandProgress;
    CGFloat botE = br * kContinuousExtent;

    // Symmetric continuous squircle corners matching macOS hardware notch geometry (`kCACornerCurveContinuous`).
    NSBezierPath *bg = [NSBezierPath bezierPath];
    [bg moveToPoint:NSMakePoint(0, 0)];
    if (earW > 0.0) {
        CGFloat topR = earW / kContinuousExtent;
        auto leftTopPt = ^NSPoint(CGFloat u, CGFloat v) {
          return NSMakePoint(xl - u * topR, v * topR);
        };
        [bg curveToPoint:leftTopPt(0.6314938, 0.0749114)
            controlPoint1:leftTopPt(1.0884932, 0.0)
            controlPoint2:leftTopPt(0.8684069, 0.0)];
        [bg curveToPoint:leftTopPt(0.0749114, 0.6314938)
            controlPoint1:leftTopPt(0.3728239, 0.1690601)
            controlPoint2:leftTopPt(0.1690601, 0.3728239)];
        [bg curveToPoint:NSMakePoint(xl, earW)
            controlPoint1:leftTopPt(0.0, 0.8684069)
            controlPoint2:leftTopPt(0.0, 1.0884932)];
    }
    [bg lineToPoint:NSMakePoint(xl, h - botE)];
    if (br > 0.0) {
        auto leftBotPt = ^NSPoint(CGFloat u, CGFloat v) {
          return NSMakePoint(xl + u * br, h - v * br);
        };
        [bg curveToPoint:leftBotPt(0.0749114, 0.6314938)
            controlPoint1:leftBotPt(0.0, 1.0884932)
            controlPoint2:leftBotPt(0.0, 0.8684069)];
        [bg curveToPoint:leftBotPt(0.6314938, 0.0749114)
            controlPoint1:leftBotPt(0.1690601, 0.3728239)
            controlPoint2:leftBotPt(0.3728239, 0.1690601)];
        [bg curveToPoint:NSMakePoint(xl + botE, h)
            controlPoint1:leftBotPt(0.8684069, 0.0)
            controlPoint2:leftBotPt(1.0884932, 0.0)];
    }
    [bg lineToPoint:NSMakePoint(xr - botE, h)];
    if (br > 0.0) {
        auto rightBotPt = ^NSPoint(CGFloat u, CGFloat v) {
          return NSMakePoint(xr - u * br, h - v * br);
        };
        [bg curveToPoint:rightBotPt(0.6314938, 0.0749114)
            controlPoint1:rightBotPt(1.0884932, 0.0)
            controlPoint2:rightBotPt(0.8684069, 0.0)];
        [bg curveToPoint:rightBotPt(0.0749114, 0.6314938)
            controlPoint1:rightBotPt(0.3728239, 0.1690601)
            controlPoint2:rightBotPt(0.1690601, 0.3728239)];
        [bg curveToPoint:NSMakePoint(xr, h - botE)
            controlPoint1:rightBotPt(0.0, 0.8684069)
            controlPoint2:rightBotPt(0.0, 1.0884932)];
    }
    [bg lineToPoint:NSMakePoint(xr, earW)];
    if (earW > 0.0) {
        CGFloat topR = earW / kContinuousExtent;
        auto rightTopPt = ^NSPoint(CGFloat u, CGFloat v) {
          return NSMakePoint(xr + u * topR, v * topR);
        };
        [bg curveToPoint:rightTopPt(0.0749114, 0.6314938)
            controlPoint1:rightTopPt(0.0, 1.0884932)
            controlPoint2:rightTopPt(0.0, 0.8684069)];
        [bg curveToPoint:rightTopPt(0.6314938, 0.0749114)
            controlPoint1:rightTopPt(0.1690601, 0.3728239)
            controlPoint2:rightTopPt(0.3728239, 0.1690601)];
        [bg curveToPoint:NSMakePoint(w, 0)
            controlPoint1:rightTopPt(0.8684069, 0.0)
            controlPoint2:rightTopPt(1.0884932, 0.0)];
    }
    [bg closePath];
    return bg;
}
- (NSView *)hitTest:(NSPoint)point {
    NSPoint local = [self convertPoint:point fromView:self.superview];
    NSRect island = NSIsEmptyRect(self.islandRect) ? self.bounds : self.islandRect;
    if (!NSPointInRect(local, island)) return nil;
    NSPoint inIsland = NSMakePoint(local.x - island.origin.x, local.y - island.origin.y);
    return [[self islandPathForSize:island.size] containsPoint:inIsland] ? self : nil;
}
- (void)mouseDown:(NSEvent *)event {
    ClowdyNotchController *controller = self.controller;
    BOOL rightClick = (event.modifierFlags & NSEventModifierFlagControl) != 0;
    if (controller) [controller handleMouseClick:rightClick];
}
- (void)rightMouseDown:(NSEvent *)event {
    ClowdyNotchController *controller = self.controller;
    if (controller) [controller handleMouseClick:YES];
}
- (void)drawRect:(NSRect)dirtyRect {
    NSRect island = NSIsEmptyRect(self.islandRect) ? self.bounds : self.islandRect;
    [NSGraphicsContext saveGraphicsState];
    if (island.origin.x != 0.0 || island.origin.y != 0.0) {
        NSAffineTransform *tx = [NSAffineTransform transform];
        [tx translateXBy:island.origin.x yBy:island.origin.y];
        [tx concat];
    }
    [self drawIslandInSize:island.size];
    [NSGraphicsContext restoreGraphicsState];
}
- (void)drawIslandInSize:(NSSize)size {
    CGFloat w = size.width;
    CGFloat h = size.height;
    CGFloat topH = self.compactHeight > 0.0 ? self.compactHeight : h;
    CGFloat earW = MIN(notchEarWidth(topH), w / 3.0);
    CGFloat xl = earW;
    CGFloat xr = w - earW;

    NSBezierPath *bg = [self islandPathForSize:size];
    [[NSColor blackColor] setFill];
    [bg fill];

    CGFloat topMidY = topH / 2.0;
    CGFloat markW = exactMarkWidth();
    CGFloat leftWingRoom = MAX(0.0, self.notchInsetLeft - xl);
    CGFloat markX = xl + kWingOuterPad + (ceil(markW) - markW) / 2.0;
    if (self.expandProgress > 0.0 && leftWingRoom > markW + 8.0) {
        // Nudge mark smoothly when the wing widens beyond the compact width.
        CGFloat compactMarkX = markX;
        CGFloat expandedMarkX = xl + 14.0;
        markX = compactMarkX + (expandedMarkX - compactMarkX) * self.expandProgress;
    }
    CGFloat compactAlpha = 1.0 - MIN(1.0, self.expandProgress * 2.5);
    BOOL hasNoteSpaceIcon = (self.notification &&
                             (self.notification.projectIconImage || self.notification.projectPersonal ||
                              self.notification.projectName.length > 0));
    CGFloat markAlpha = hasNoteSpaceIcon ? (0.95 * compactAlpha) : 0.95;
    if (markAlpha > 0.01 && (leftWingRoom >= markW + 2.0 || (!hasNoteSpaceIcon && self.expandProgress > 0.25))) {
        drawClowdyMark(NSMakeRect(markX, topMidY - kMarkHeight / 2.0, markW, kMarkHeight), markAlpha);
    }

    if (self.notification && self.expandProgress > 0.02) {
        [self drawExpandedNotificationInWidth:w height:h topHeight:topH xl:xl xr:xr];
        return;
    }

    if (compactAlpha <= 0.01) return;

    NSFont *font = counterFont();
    CGFloat textY = topMidY - font.ascender + font.capHeight / 2.0;
    NSArray<ClowdyIndicatorItem *> *items = self.items;
    CGFloat rightW = rightItemsWidth(items);
    CGFloat x = xr - kWingOuterPad - rightW;
    if (x < self.notchInsetRight) return;

    if (items.count == 0) {
        [@"0" drawAtPoint:NSMakePoint(x, textY) withAttributes:counterAttributes(0.55 * compactAlpha)];
        return;
    }

    NSDictionary<NSAttributedStringKey, id> *attrs = counterAttributes(0.95 * compactAlpha);
    for (NSUInteger i = 0; i < items.count; i++) {
        ClowdyIndicatorItem *item = items[i];
        if (item.kind == ClowdyIndicatorDrafts) {
            NSImage *pen = [NSImage imageWithSystemSymbolName:@"pencil" accessibilityDescription:nil];
            if (pen) {
                NSImageSymbolConfiguration *cfg = [NSImageSymbolConfiguration configurationWithPointSize:10.0
                                                                                                  weight:NSFontWeightSemibold];
                if (@available(macOS 12.0, *)) {
                    cfg = [cfg configurationByApplyingConfiguration:
                                   [NSImageSymbolConfiguration
                                       configurationWithHierarchicalColor:[NSColor colorWithWhite:1.0
                                                                                            alpha:0.75 * compactAlpha]]];
                }
                pen = [pen imageWithSymbolConfiguration:cfg];
                NSRect penRect = NSMakeRect(x, topMidY - kPenSize / 2.0, kPenSize, kPenSize);
                [pen drawInRect:penRect fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1.0];
            }
        } else {
            drawStatusMark(NSMakePoint(x + itemMarkSize(item.kind) / 2.0, topMidY),
                           colorForIndicator(item.kind), compactAlpha, item.countdown);
        }
        x += itemMarkSize(item.kind) + kDotTextGap;
        NSSize textSize = [item.text sizeWithAttributes:attrs];
        [item.text drawAtPoint:NSMakePoint(x, textY) withAttributes:attrs];
        x += ceil(textSize.width);
        if (i + 1 < items.count) x += kItemGap;
    }
}

- (void)drawExpandedNotificationInWidth:(CGFloat)w
                                 height:(CGFloat)h
                              topHeight:(CGFloat)topH
                                     xl:(CGFloat)xl
                                     xr:(CGFloat)xr {
    ClowdyNotchNotification *note = self.notification;
    if (!note) return;
    CGFloat t = self.expandProgress;
    CGFloat alpha = MAX(0.0, MIN(1.0, (t - 0.30) / 0.70));
    if (alpha <= 0.01) return;

    NSColor *tone = colorForNotification(note.kind);
    CGFloat topMidY = topH / 2.0;

    // Top-left wing area: space icon (falls back to the Clowdy mark when no space info is present).
    if (note.projectIconImage || note.projectPersonal || note.projectName.length > 0) {
        CGFloat iconSize = 14.0;
        NSRect iconRect = NSMakeRect(xl + 14.0, topMidY - iconSize / 2.0, iconSize, iconSize);
        if (NSMaxX(iconRect) <= self.notchInsetLeft - 2.0) {
            drawSpaceBadge(iconRect, note, alpha);
        }
    }

    // Top-right wing area (outside physical notch): space name only.
    CGFloat rightStart = self.notchInsetRight + 6.0;
    CGFloat rightEnd = xr - 14.0;
    if (note.projectName.length > 0 && rightEnd - rightStart > 16.0) {
        NSMutableParagraphStyle *pStyle = [[NSMutableParagraphStyle alloc] init];
        pStyle.lineBreakMode = NSLineBreakByTruncatingTail;
        pStyle.alignment = NSTextAlignmentRight;
        NSFont *projFont = [NSFont systemFontOfSize:11.0 weight:NSFontWeightMedium];
        NSDictionary *projAttrs = @{
            NSFontAttributeName : projFont,
            NSForegroundColorAttributeName : [NSColor colorWithWhite:1.0 alpha:0.62 * alpha],
            NSParagraphStyleAttributeName : pStyle,
        };
        CGFloat textY = topMidY - projFont.ascender + projFont.capHeight / 2.0 - 1.0;
        [note.projectName drawInRect:NSMakeRect(rightStart, textY, rightEnd - rightStart, projFont.pointSize + 6.0)
                      withAttributes:projAttrs];
    }

    // Bottom notification body below the notch (`y = topH .. h`).
    CGFloat bodyTop = topH + 2.0;
    CGFloat bodyHeight = MAX(0.0, h - bodyTop - 10.0);
    if (bodyHeight < 20.0) return;

    CGFloat bodyLeft = xl + 16.0;
    CGFloat bodyRight = xr - 16.0;
    CGFloat bodyMidY = bodyTop + bodyHeight / 2.0;

    CGFloat badgeSize = 24.0;
    NSRect badgeRect = NSMakeRect(bodyLeft, bodyMidY - badgeSize / 2.0, badgeSize, badgeSize);
    NSBezierPath *badgeBg = [NSBezierPath bezierPathWithOvalInRect:badgeRect];
    [[tone colorWithAlphaComponent:0.20 * alpha] setFill];
    [badgeBg fill];

    drawStatusMark(NSMakePoint(NSMidX(badgeRect), NSMidY(badgeRect)), tone, alpha, note.countdown);

    CGFloat textX = bodyLeft + badgeSize + 10.0;
    CGFloat textW = MAX(20.0, bodyRight - textX);
    NSMutableParagraphStyle *trunc = [[NSMutableParagraphStyle alloc] init];
    trunc.lineBreakMode = NSLineBreakByTruncatingTail;

    NSFont *titleFont = [NSFont systemFontOfSize:12.5 weight:NSFontWeightSemibold];
    NSDictionary *titleAttrs = @{
        NSFontAttributeName : titleFont,
        NSForegroundColorAttributeName : [NSColor colorWithWhite:1.0 alpha:0.95 * alpha],
        NSParagraphStyleAttributeName : trunc,
    };
    NSFont *subFont = [NSFont systemFontOfSize:11.0 weight:NSFontWeightRegular];
    NSDictionary *subAttrs = @{
        NSFontAttributeName : subFont,
        NSForegroundColorAttributeName : [NSColor colorWithWhite:1.0 alpha:0.64 * alpha],
        NSParagraphStyleAttributeName : trunc,
    };

    CGFloat titleH = ceil(titleFont.ascender - titleFont.descender);
    CGFloat subH = ceil(subFont.ascender - subFont.descender);
    CGFloat stackH = titleH + 2.0 + subH;
    CGFloat stackTop = bodyMidY - stackH / 2.0;
    [note.title drawInRect:NSMakeRect(textX, stackTop, textW, titleH + 2.0) withAttributes:titleAttrs];
    [note.subtitle drawInRect:NSMakeRect(textX, stackTop + titleH + 2.0, textW, subH + 2.0) withAttributes:subAttrs];
}
@end

@implementation ClowdyNotchController
- (instancetype)initWithEnv:(napi_env)env
                    onClick:(napi_ref)onClick
               onRightClick:(napi_ref)onRightClick
        onNotificationClick:(napi_ref)onNotificationClick
             onAvailability:(napi_ref)onAvailability {
    self = [super init];
    if (!self) return nil;
    _env = env;
    _onClickRef = onClick;
    _onRightClickRef = onRightClick;
    _onNotificationClickRef = onNotificationClick;
    _onAvailabilityRef = onAvailability;

    ClowdyNotchWingView *view = [[ClowdyNotchWingView alloc] initWithFrame:NSMakeRect(0, 0, 240, 32)];
    view.controller = self;
    view.items = @[];
    view.compactHeight = 32.0;
    _wingView = view;

    NSPanel *panel = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 240, 32)
                                                styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
                                                  backing:NSBackingStoreBuffered
                                                    defer:NO];
    panel.level = (NSWindowLevel)(CGWindowLevelForKey(kCGMainMenuWindowLevelKey) + 3);
    panel.collectionBehavior = (NSWindowCollectionBehaviorCanJoinAllSpaces |
                                NSWindowCollectionBehaviorFullScreenAuxiliary |
                                NSWindowCollectionBehaviorStationary |
                                NSWindowCollectionBehaviorIgnoresCycle);
    panel.opaque = NO;
    panel.backgroundColor = NSColor.clearColor;
    panel.hasShadow = NO;
    panel.movable = NO;
    panel.hidesOnDeactivate = NO;
    panel.contentView = view;
    _panel = panel;

    __weak ClowdyNotchController *weakSelf = self;
    _screenObserver = [NSNotificationCenter.defaultCenter
        addObserverForName:NSApplicationDidChangeScreenParametersNotification
                    object:nil
                     queue:NSOperationQueue.mainQueue
                usingBlock:^(NSNotification *note) {
                  [weakSelf refreshScreenAndVisibility:YES];
                }];
    _spaceObserver = [NSWorkspace.sharedWorkspace.notificationCenter
        addObserverForName:NSWorkspaceActiveSpaceDidChangeNotification
                    object:nil
                     queue:NSOperationQueue.mainQueue
                usingBlock:^(NSNotification *note) {
                  [weakSelf refreshScreenAndVisibility:NO];
                  // Re-check after Space/fullscreen transitions settle, when menuBarVisible finishes updating.
                  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.35 * NSEC_PER_SEC)),
                                 dispatch_get_main_queue(), ^{
                                   [weakSelf refreshScreenAndVisibility:NO];
                                 });
                }];
    _appObserver = [NSWorkspace.sharedWorkspace.notificationCenter
        addObserverForName:NSWorkspaceDidActivateApplicationNotification
                    object:nil
                     queue:NSOperationQueue.mainQueue
                usingBlock:^(NSNotification *note) {
                  [weakSelf refreshScreenAndVisibility:NO];
                }];
    _lastAvailable = (findNotchedScreen() != nil);
    return self;
}

- (void)refreshScreenAndVisibility:(BOOL)notifyAvailability {
    if (self.disposed) return;
    NSScreen *screen = findNotchedScreen();
    BOOL available = (screen != nil);
    if (notifyAvailability && available != self.lastAvailable) {
        self.lastAvailable = available;
        [self emitAvailability:available];
        if (self.disposed) return;
    } else {
        self.lastAvailable = available;
    }

    BOOL showingNotification = (self.activeNotification != nil);
    if (!available || (!self.visibleRequested && !showingNotification) || ![NSMenu menuBarVisible]) {
        [self stopAnimation];
        [self stopDismissTimer];
        self.hovered = NO;
        self.activeNotification = nil;
        self.wingView.notification = nil;
        self.wingView.islandRect = NSZeroRect;
        self.expandProgress = 0.0;
        self.wingView.expandProgress = 0.0;
        [self.panel orderOut:nil];
        [self syncCountdownTimer];
        return;
    }
    if (@available(macOS 12.0, *)) {
        CGFloat notchMinX = NSMaxX(screen.auxiliaryTopLeftArea);
        CGFloat notchMaxX = NSMinX(screen.auxiliaryTopRightArea);
        CGFloat notchHeight = screen.safeAreaInsets.top;
        CGFloat screenMaxY = NSMaxY(screen.frame);
        CGFloat earW = notchEarWidth(notchHeight);
        CGFloat notchWidth = notchMaxX - notchMinX;

        self.notchMinX = notchMinX;
        self.notchMaxX = notchMaxX;
        self.wingView.compactHeight = notchHeight;

        NSRect baseFrame;
        if (self.visibleRequested) {
            CGFloat leftExtend = earW + leftWingContentWidth();
            CGFloat rightExtend = rightWingContentWidth(self.wingView.items) + earW;
            CGFloat baseW = leftExtend + notchWidth + rightExtend;
            baseFrame = NSMakeRect(notchMinX - leftExtend, screenMaxY - notchHeight, baseW, notchHeight);
        } else {
            // Start/collapse cleanly behind the physical notch when hidden in idle.
            baseFrame = NSMakeRect(notchMinX, screenMaxY - notchHeight, notchWidth, notchHeight);
        }

        CGFloat t = self.expandProgress;
        NSRect panelFrame = baseFrame;
        NSRect islandScreenFrame = baseFrame;
        if (showingNotification) {
            CGFloat expandedW = MAX(notchWidth + 2.0 * (earW + kExpandedSideExtend), kExpandedMinWidth);
            expandedW = MIN(expandedW, screen.frame.size.width - 16.0);
            CGFloat notchMidX = (notchMinX + notchMaxX) / 2.0;
            CGFloat expandedX = round(notchMidX - expandedW / 2.0);
            CGFloat minScreenX = NSMinX(screen.frame) + 8.0;
            CGFloat maxScreenX = NSMaxX(screen.frame) - expandedW - 8.0;
            expandedX = MAX(minScreenX, MIN(maxScreenX, expandedX));
            CGFloat expandedH = ceil(notchHeight + kExpandedExtraHeight);
            NSRect expandedFrame = NSMakeRect(expandedX, screenMaxY - expandedH, expandedW, expandedH);
            // Keep the panel stationary at the union expanded bounds while animating so AppKit never resizes or shifts
            // the window vertically and leaves a 1px seam above `y = 0`.
            CGFloat minX = MIN(baseFrame.origin.x, expandedFrame.origin.x);
            CGFloat maxX = MAX(NSMaxX(baseFrame), NSMaxX(expandedFrame));
            panelFrame = NSMakeRect(minX, expandedFrame.origin.y, maxX - minX, expandedFrame.size.height);
            if (t > 0.0) {
                CGFloat currentH = notchHeight + (expandedH - notchHeight) * t;
                CGFloat currentX = baseFrame.origin.x + (expandedFrame.origin.x - baseFrame.origin.x) * t;
                CGFloat currentW = baseFrame.size.width + (expandedFrame.size.width - baseFrame.size.width) * t;
                islandScreenFrame = NSMakeRect(currentX, screenMaxY - currentH, currentW, currentH);
            }
        }

        NSRect islandRect = NSMakeRect(islandScreenFrame.origin.x - panelFrame.origin.x,
                                       0.0,
                                       islandScreenFrame.size.width,
                                       islandScreenFrame.size.height);
        self.wingView.islandRect = islandRect;
        self.wingView.notchInsetLeft = notchMinX - islandScreenFrame.origin.x;
        self.wingView.notchInsetRight =
            NSMaxX(islandScreenFrame) - notchMaxX > 0.0 ? (notchMaxX - islandScreenFrame.origin.x) : islandScreenFrame.size.width;
        self.wingView.expandProgress = t;

        if (!NSEqualRects(self.panel.frame, panelFrame)) {
            [self.panel setFrame:panelFrame display:YES];
        } else {
            if (!NSEqualRects(self.wingView.trackedIslandRect, islandRect)) {
                [self.wingView updateTrackingAreas];
            }
            [self.wingView setNeedsDisplay:YES];
        }
        [self.panel orderFrontRegardless];
        [self syncCountdownTimer];
    }
}

- (void)syncCountdownTimer {
    BOOL counting = NO;
    if (self.panel.visible) {
        counting = self.activeNotification && self.activeNotification.countdown.share() > 0.0;
        for (ClowdyIndicatorItem *item in self.wingView.items) {
            counting = counting || item.countdown.share() > 0.0;
        }
    }
    if (!counting) {
        [self.countdownTimer invalidate];
        self.countdownTimer = nil;
    } else if (!self.countdownTimer) {
        __weak ClowdyNotchController *weakSelf = self;
        self.countdownTimer = [NSTimer scheduledTimerWithTimeInterval:1.0 repeats:YES block:^(NSTimer *timer) {
            [weakSelf.wingView setNeedsDisplay:YES];
            [weakSelf syncCountdownTimer];
        }];
    }
}

- (void)stopAnimation {
    if (self.animTimer) {
        [self.animTimer invalidate];
        self.animTimer = nil;
    }
}

- (void)stopDismissTimer {
    if (self.dismissTimer) {
        [self.dismissTimer invalidate];
        self.dismissTimer = nil;
    }
}

- (void)scheduleDismissAfter:(NSTimeInterval)seconds {
    [self stopDismissTimer];
    if (self.disposed || !self.activeNotification || self.hovered) return;
    __weak ClowdyNotchController *weakSelf = self;
    self.dismissTimer = [NSTimer scheduledTimerWithTimeInterval:seconds
                                                         repeats:NO
                                                           block:^(NSTimer *timer) {
                                                             [weakSelf collapseNotification];
                                                           }];
}

- (void)animateToProgress:(CGFloat)target duration:(NSTimeInterval)duration collapsing:(BOOL)collapsing {
    [self stopAnimation];
    self.collapsing = collapsing;
    if (NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion || duration <= 0.0) {
        self.expandProgress = target;
        if (collapsing && target <= 0.0) {
            self.hovered = NO;
            self.activeNotification = nil;
            self.wingView.notification = nil;
            self.collapsing = NO;
        }
        [self refreshScreenAndVisibility:NO];
        return;
    }
    self.animStartProgress = self.expandProgress;
    self.animTargetProgress = target;
    self.animStartTime = NSDate.timeIntervalSinceReferenceDate;
    self.animDuration = duration;
    __weak ClowdyNotchController *weakSelf = self;
    self.animTimer = [NSTimer scheduledTimerWithTimeInterval:1.0 / 120.0
                                                      repeats:YES
                                                        block:^(NSTimer *timer) {
                                                          [weakSelf tickAnimation];
                                                        }];
    [[NSRunLoop currentRunLoop] addTimer:self.animTimer forMode:NSRunLoopCommonModes];
}

- (void)tickAnimation {
    if (self.disposed) {
        [self stopAnimation];
        return;
    }
    NSTimeInterval elapsed = NSDate.timeIntervalSinceReferenceDate - self.animStartTime;
    CGFloat raw = self.animDuration > 0.0 ? MIN(1.0, MAX(0.0, elapsed / self.animDuration)) : 1.0;
    CGFloat eased = easeOutCubic(raw);
    self.expandProgress = self.animStartProgress + (self.animTargetProgress - self.animStartProgress) * eased;
    if (raw >= 1.0) {
        [self stopAnimation];
        self.expandProgress = self.animTargetProgress;
        if (self.collapsing && self.animTargetProgress <= 0.0) {
            self.hovered = NO;
            self.activeNotification = nil;
            self.wingView.notification = nil;
            self.collapsing = NO;
        }
    }
    [self refreshScreenAndVisibility:NO];
}

- (void)collapseNotification {
    [self stopDismissTimer];
    if (!self.activeNotification || self.collapsing) return;
    [self animateToProgress:0.0 duration:kCollapseDuration collapsing:YES];
}

- (void)setHoverState:(BOOL)hovered {
    if (self.hovered == hovered) return;
    self.hovered = hovered;
    if (!self.activeNotification || self.collapsing) return;
    if (hovered) {
        [self stopDismissTimer];
    } else {
        [self scheduleDismissAfter:kHoverExitDismissSeconds];
    }
}

- (BOOL)showNotification:(ClowdyNotchNotification *)notification {
    if (self.disposed) return NO;
    NSScreen *screen = findNotchedScreen();
    if (!screen || ![NSMenu menuBarVisible]) return NO;

    self.activeNotification = notification;
    self.wingView.notification = notification;
    self.collapsing = NO;
    self.notificationClicked = NO;
    [self animateToProgress:1.0 duration:kExpandDuration collapsing:NO];
    [self scheduleDismissAfter:kAutoDismissSeconds];
    return YES;
}

- (void)updateVisible:(BOOL)visible items:(NSArray<ClowdyIndicatorItem *> *)items {
    if (self.disposed) return;
    self.visibleRequested = visible;
    self.wingView.items = items;
    [self.wingView setNeedsDisplay:YES];
    [self refreshScreenAndVisibility:NO];
}

- (void)emitAvailability:(BOOL)available {
    if (self.disposed || !self.env || !self.onAvailabilityRef) return;
    napi_env env = self.env;
    napi_handle_scope scope;
    if (napi_open_handle_scope(env, &scope) != napi_ok) return;
    napi_value fn, global, arg, result;
    napi_get_reference_value(env, self.onAvailabilityRef, &fn);
    napi_get_global(env, &global);
    napi_get_boolean(env, available, &arg);
    napi_make_callback(env, nullptr, global, fn, 1, &arg, &result);
    napi_close_handle_scope(env, scope);
}

- (void)emitNotificationClick:(ClowdyNotchNotification *)note {
    if (self.disposed || !self.env || !self.onNotificationClickRef || !note) return;
    napi_env env = self.env;
    napi_handle_scope scope;
    if (napi_open_handle_scope(env, &scope) != napi_ok) return;
    napi_value fn, global, payload, vProj, vChat, result;
    napi_create_object(env, &payload);
    napi_create_string_utf8(env, note.projectId.UTF8String ?: "", NAPI_AUTO_LENGTH, &vProj);
    napi_create_string_utf8(env, note.chatId.UTF8String ?: "", NAPI_AUTO_LENGTH, &vChat);
    napi_set_named_property(env, payload, "projectId", vProj);
    napi_set_named_property(env, payload, "chatId", vChat);
    napi_get_reference_value(env, self.onNotificationClickRef, &fn);
    napi_get_global(env, &global);
    napi_make_callback(env, nullptr, global, fn, 1, &payload, &result);
    napi_close_handle_scope(env, scope);
}

- (void)handleMouseClick:(BOOL)rightClick {
    if (self.disposed || !self.env) return;
    if (self.activeNotification) {
        if (!rightClick && self.onNotificationClickRef) {
            if (self.notificationClicked) return;
            self.notificationClicked = YES;
            ClowdyNotchNotification *note = self.activeNotification;
            [self collapseNotification];
            [self emitNotificationClick:note];
            return;
        }

        [self stopAnimation];
        [self stopDismissTimer];
        self.hovered = NO;
        self.activeNotification = nil;
        self.wingView.notification = nil;
        self.collapsing = NO;
        self.expandProgress = 0.0;
        [self refreshScreenAndVisibility:NO];
    }

    napi_ref ref = rightClick ? self.onRightClickRef : self.onClickRef;
    if (!ref) return;

    NSRect frame = self.panel.frame;
    NSScreen *primary = NSScreen.screens.firstObject;
    CGFloat primaryHeight = primary ? primary.frame.size.height : frame.origin.y + frame.size.height;
    CGFloat electronX = self.notchMinX;
    CGFloat electronY = primaryHeight - NSMaxY(frame);
    CGFloat electronW = MAX(1.0, self.notchMaxX - self.notchMinX);
    CGFloat electronH = frame.size.height;

    napi_env env = self.env;
    napi_handle_scope scope;
    if (napi_open_handle_scope(env, &scope) != napi_ok) return;
    napi_value fn, global, anchor, vx, vy, vw, vh, result;
    napi_create_object(env, &anchor);
    napi_create_double(env, electronX, &vx);
    napi_create_double(env, electronY, &vy);
    napi_create_double(env, electronW, &vw);
    napi_create_double(env, electronH, &vh);
    napi_set_named_property(env, anchor, "x", vx);
    napi_set_named_property(env, anchor, "y", vy);
    napi_set_named_property(env, anchor, "width", vw);
    napi_set_named_property(env, anchor, "height", vh);

    napi_get_reference_value(env, ref, &fn);
    napi_get_global(env, &global);
    napi_make_callback(env, nullptr, global, fn, 1, &anchor, &result);
    napi_close_handle_scope(env, scope);
}

- (void)dispose {
    if (self.disposed) return;
    self.disposed = YES;
    [self.countdownTimer invalidate];
    self.countdownTimer = nil;
    [self stopAnimation];
    [self stopDismissTimer];
    if (self.screenObserver) {
        [NSNotificationCenter.defaultCenter removeObserver:self.screenObserver];
        self.screenObserver = nil;
    }
    if (self.spaceObserver) {
        [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:self.spaceObserver];
        self.spaceObserver = nil;
    }
    if (self.appObserver) {
        [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:self.appObserver];
        self.appObserver = nil;
    }
    self.wingView.controller = nil;
    [self.panel orderOut:nil];
    [self.panel close];
    self.panel = nil;
    self.wingView = nil;
    if (self.env) {
        if (self.onClickRef) napi_delete_reference(self.env, self.onClickRef);
        if (self.onRightClickRef) napi_delete_reference(self.env, self.onRightClickRef);
        if (self.onNotificationClickRef) napi_delete_reference(self.env, self.onNotificationClickRef);
        if (self.onAvailabilityRef) napi_delete_reference(self.env, self.onAvailabilityRef);
    }
    self.onClickRef = nullptr;
    self.onRightClickRef = nullptr;
    self.onNotificationClickRef = nullptr;
    self.onAvailabilityRef = nullptr;
    self.env = nullptr;
}
@end

static NSString *readStringProp(napi_env env, napi_value obj, const char *name) {
    napi_value val;
    if (napi_get_named_property(env, obj, name, &val) != napi_ok) return @"";
    napi_valuetype type;
    if (napi_typeof(env, val, &type) != napi_ok || type != napi_string) return @"";
    size_t len = 0;
    if (napi_get_value_string_utf8(env, val, nullptr, 0, &len) != napi_ok) return @"";
    NSMutableData *buf = [NSMutableData dataWithLength:len + 1];
    napi_get_value_string_utf8(env, val, (char *)buf.mutableBytes, len + 1, &len);
    return [NSString stringWithUTF8String:(const char *)buf.bytes] ?: @"";
}

static ClowdyCountdown readCountdown(napi_env env, napi_value obj, const char *name) {
    ClowdyCountdown countdown;
    napi_value value, field;
    napi_valuetype kind;
    if (napi_get_named_property(env, obj, name, &value) != napi_ok ||
        napi_typeof(env, value, &kind) != napi_ok || kind != napi_object) return {};
    if (napi_get_named_property(env, value, "from", &field) != napi_ok ||
        napi_get_value_double(env, field, &countdown.from) != napi_ok ||
        napi_get_named_property(env, value, "at", &field) != napi_ok ||
        napi_get_value_double(env, field, &countdown.at) != napi_ok) return {};
    return countdown;
}

static napi_value updateWing(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    void *data = nullptr;
    napi_get_cb_info(env, info, &argc, args, nullptr, &data);
    ClowdyNotchController *controller = (__bridge ClowdyNotchController *)data;
    if (!controller || controller.disposed || argc < 1) return nullptr;

    napi_value payload = args[0];
    ClowdyCountdown countdown = readCountdown(env, payload, "autoAnswer");
    bool hasAlertCountdown = false;
    if (napi_has_named_property(env, payload, "alertAutoAnswer", &hasAlertCountdown) == napi_ok && hasAlertCountdown) {
        controller.activeNotification.countdown = readCountdown(env, payload, "alertAutoAnswer");
    }
    napi_value vVisible, vIndicators;
    bool visible = false;
    if (napi_get_named_property(env, payload, "visible", &vVisible) == napi_ok) {
        napi_get_value_bool(env, vVisible, &visible);
    }

    NSMutableArray<ClowdyIndicatorItem *> *items = [NSMutableArray array];
    if (napi_get_named_property(env, payload, "indicators", &vIndicators) == napi_ok) {
        bool isArray = false;
        napi_is_array(env, vIndicators, &isArray);
        if (isArray) {
            uint32_t count = 0;
            napi_get_array_length(env, vIndicators, &count);
            for (uint32_t i = 0; i < count && i < 2; i++) {
                napi_value entry;
                if (napi_get_element(env, vIndicators, i, &entry) != napi_ok) continue;
                NSString *kindStr = readStringProp(env, entry, "kind");
                napi_value vCount;
                int64_t num = 0;
                if (napi_get_named_property(env, entry, "count", &vCount) == napi_ok) {
                    napi_get_value_int64(env, vCount, &num);
                }
                if (num <= 0) continue;
                ClowdyIndicatorItem *item = [ClowdyIndicatorItem new];
                if ([kindStr isEqualToString:@"working"]) item.kind = ClowdyIndicatorWorking;
                else if ([kindStr isEqualToString:@"attention"]) item.kind = ClowdyIndicatorAttention;
                else if ([kindStr isEqualToString:@"unread"]) item.kind = ClowdyIndicatorUnread;
                else item.kind = ClowdyIndicatorDrafts;
                if (item.kind == ClowdyIndicatorAttention) item.countdown = countdown;
                item.text = num > 99 ? @"99+" : [NSString stringWithFormat:@"%lld", num];
                [items addObject:item];
            }
        }
    }
    [controller updateVisible:visible items:items];
    return nullptr;
}

static napi_value notifyWing(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    void *data = nullptr;
    napi_get_cb_info(env, info, &argc, args, nullptr, &data);
    ClowdyNotchController *controller = (__bridge ClowdyNotchController *)data;
    napi_value result;
    if (!controller || controller.disposed || argc < 1) {
        napi_get_boolean(env, false, &result);
        return result;
    }
    napi_valuetype type;
    if (napi_typeof(env, args[0], &type) != napi_ok || type != napi_object) {
        napi_get_boolean(env, false, &result);
        return result;
    }

    ClowdyNotchNotification *note = [ClowdyNotchNotification new];
    NSString *kindStr = readStringProp(env, args[0], "kind");
    if ([kindStr isEqualToString:@"failure"]) note.kind = ClowdyNotificationFailure;
    else if ([kindStr isEqualToString:@"attention"]) note.kind = ClowdyNotificationAttention;
    else note.kind = ClowdyNotificationCompletion;
    if (note.kind == ClowdyNotificationAttention) note.countdown = readCountdown(env, args[0], "autoAnswer");

    note.title = readStringProp(env, args[0], "title");
    note.subtitle = readStringProp(env, args[0], "body");
    note.projectName = readStringProp(env, args[0], "projectName");
    note.projectHue = -1;
    note.projectPersonal = NO;
    napi_value vProjectIcon;
    napi_valuetype iconType;
    if (napi_get_named_property(env, args[0], "projectIcon", &vProjectIcon) == napi_ok &&
        napi_typeof(env, vProjectIcon, &iconType) == napi_ok && iconType == napi_object) {
        napi_value vHue, vPersonal;
        napi_valuetype propType;
        if (napi_get_named_property(env, vProjectIcon, "hue", &vHue) == napi_ok &&
            napi_typeof(env, vHue, &propType) == napi_ok && propType == napi_number) {
            int64_t hueVal = -1;
            if (napi_get_value_int64(env, vHue, &hueVal) == napi_ok && hueVal >= 0 && hueVal < 360) {
                note.projectHue = (NSInteger)hueVal;
            }
        }
        if (napi_get_named_property(env, vProjectIcon, "personal", &vPersonal) == napi_ok &&
            napi_typeof(env, vPersonal, &propType) == napi_ok && propType == napi_boolean) {
            bool personalVal = false;
            if (napi_get_value_bool(env, vPersonal, &personalVal) == napi_ok) {
                note.projectPersonal = personalVal ? YES : NO;
            }
        }
    }
    NSString *iconDataUrl = readStringProp(env, args[0], "projectIconDataUrl");
    if ([iconDataUrl hasPrefix:@"data:image/png;base64,"]) {
        NSString *b64 = [iconDataUrl substringFromIndex:@"data:image/png;base64,".length];
        NSData *pngData = [[NSData alloc] initWithBase64EncodedString:b64
                                                              options:NSDataBase64DecodingIgnoreUnknownCharacters];
        if (pngData.length > 0) {
            NSImage *img = [[NSImage alloc] initWithData:pngData];
            if (img && img.isValid) note.projectIconImage = img;
        }
    }
    note.projectId = readStringProp(env, args[0], "projectId");
    note.chatId = readStringProp(env, args[0], "chatId");

    BOOL shown = [controller showNotification:note];
    napi_get_boolean(env, shown, &result);
    return result;
}

static napi_value disposeWing(napi_env env, napi_callback_info info) {
    void *data = nullptr;
    napi_get_cb_info(env, info, nullptr, nullptr, nullptr, &data);
    [(__bridge ClowdyNotchController *)data dispose];
    return nullptr;
}

static void releaseController(napi_env env, void *data, void *hint) {
    ClowdyNotchController *controller = (__bridge_transfer ClowdyNotchController *)data;
    [controller dispose];
}

static void releaseHandle(napi_env env, void *data, void *hint) {
    ClowdyNotchController *controller = (__bridge_transfer ClowdyNotchController *)data;
    (void)controller;
}

static napi_value hasNotch(napi_env env, napi_callback_info info) {
    napi_value result;
    napi_get_boolean(env, findNotchedScreen() != nil, &result);
    return result;
}

static napi_value hasIsland(napi_env env, napi_callback_info info) {
    napi_value result;
    napi_get_boolean(env, findScreenWithCutout(ClowdyCutoutIsland) != nil, &result);
    return result;
}

static napi_ref optionalCallbackRef(napi_env env, napi_value obj, const char *name) {
    napi_value fn;
    napi_valuetype type;
    if (napi_get_named_property(env, obj, name, &fn) != napi_ok || napi_typeof(env, fn, &type) != napi_ok ||
        type != napi_function) {
        return nullptr;
    }
    napi_ref ref = nullptr;
    napi_create_reference(env, fn, 1, &ref);
    return ref;
}

static napi_value createWing(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    napi_valuetype type;
    if (argc != 1 || napi_typeof(env, args[0], &type) != napi_ok || type != napi_object) {
        napi_throw_type_error(env, nullptr, "Expected options object");
        return nullptr;
    }

    napi_ref onClick = optionalCallbackRef(env, args[0], "onClick");
    napi_ref onRightClick = optionalCallbackRef(env, args[0], "onRightClick");
    napi_ref onNotificationClick = optionalCallbackRef(env, args[0], "onNotificationClick");
    napi_ref onAvailability = optionalCallbackRef(env, args[0], "onAvailabilityChange");

    ClowdyNotchController *controller = [[ClowdyNotchController alloc] initWithEnv:env
                                                                          onClick:onClick
                                                                     onRightClick:onRightClick
                                                              onNotificationClick:onNotificationClick
                                                                   onAvailability:onAvailability];
    void *owned = (__bridge_retained void *)controller;
    void *updateData = (__bridge_retained void *)controller;
    void *notifyData = (__bridge_retained void *)controller;
    void *disposeData = (__bridge_retained void *)controller;
    napi_value result, updateFn, notifyFn, disposeFn;
    napi_create_object(env, &result);
    napi_create_function(env, "update", NAPI_AUTO_LENGTH, updateWing, updateData, &updateFn);
    napi_create_function(env, "notify", NAPI_AUTO_LENGTH, notifyWing, notifyData, &notifyFn);
    napi_create_function(env, "dispose", NAPI_AUTO_LENGTH, disposeWing, disposeData, &disposeFn);
    napi_set_named_property(env, result, "update", updateFn);
    napi_set_named_property(env, result, "notify", notifyFn);
    napi_set_named_property(env, result, "dispose", disposeFn);
    napi_add_finalizer(env, updateFn, updateData, releaseHandle, nullptr, nullptr);
    napi_add_finalizer(env, notifyFn, notifyData, releaseHandle, nullptr, nullptr);
    napi_add_finalizer(env, disposeFn, disposeData, releaseHandle, nullptr, nullptr);
    napi_add_finalizer(env, result, owned, releaseController, nullptr, nullptr);
    return result;
}

NAPI_MODULE_INIT() {
    napi_value hasFn, hasIslandFn, createFn;
    napi_create_function(env, "hasNotch", NAPI_AUTO_LENGTH, hasNotch, nullptr, &hasFn);
    napi_create_function(env, "hasIsland", NAPI_AUTO_LENGTH, hasIsland, nullptr, &hasIslandFn);
    napi_create_function(env, "create", NAPI_AUTO_LENGTH, createWing, nullptr, &createFn);
    napi_set_named_property(env, exports, "hasNotch", hasFn);
    napi_set_named_property(env, exports, "hasIsland", hasIslandFn);
    napi_set_named_property(env, exports, "create", createFn);
    return exports;
}
