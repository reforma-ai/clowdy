// Native macOS right-of-notch status wing (`notch-activity.node`).
// Uses public AppKit APIs only (`NSScreen.safeAreaInsets`, `auxiliaryTopLeftArea`, `auxiliaryTopRightArea`,
// non-activating `NSPanel`, `NSMenu.menuBarVisible`). Builds on macOS 12+ (minimum target 12.0).
#import <AppKit/AppKit.h>
#include <node_api.h>

static constexpr CGFloat kHiddenLeftOverlap = 8.0;
static constexpr CGFloat kContinuousExtent = 1.5286648;
static constexpr CGFloat kInnerLeadingPad = 5.0;
static constexpr CGFloat kInnerTrailingPad = 7.0;
static constexpr CGFloat kItemGap = 7.0;
static constexpr CGFloat kDotSize = 7.0;
static constexpr CGFloat kDotTextGap = 3.5;
static constexpr CGFloat kPenSize = 11.0;

static CGFloat notchEarRadius(CGFloat height) {
    return MIN(8.0, MAX(4.0, round(height * 0.19)));
}

static CGFloat notchEarWidth(CGFloat height) {
    return ceil(notchEarRadius(height) * kContinuousExtent);
}

static CGFloat notchBottomRadius(CGFloat height, CGFloat maxRadius) {
    return MIN(maxRadius, MAX(6.0, round(height * 0.34)));
}

typedef NS_ENUM(NSInteger, ClowdyIndicatorKind) {
    ClowdyIndicatorDrafts = 0,
    ClowdyIndicatorUnread = 1,
    ClowdyIndicatorAttention = 2,
    ClowdyIndicatorWorking = 3,
};

@interface ClowdyIndicatorItem : NSObject
@property(nonatomic) ClowdyIndicatorKind kind;
@property(nonatomic, copy) NSString *text;
@end

@implementation ClowdyIndicatorItem
@end

@class ClowdyNotchController;

@interface ClowdyNotchWingView : NSView
@property(nonatomic, weak) ClowdyNotchController *controller;
@property(nonatomic, copy) NSArray<ClowdyIndicatorItem *> *items;
@end

@interface ClowdyNotchController : NSObject
@property(nonatomic) napi_env env;
@property(nonatomic) napi_ref onClickRef;
@property(nonatomic) napi_ref onRightClickRef;
@property(nonatomic) napi_ref onAvailabilityRef;
@property(nonatomic, strong) NSPanel *panel;
@property(nonatomic, strong) ClowdyNotchWingView *wingView;
@property(nonatomic) BOOL visibleRequested;
@property(nonatomic) BOOL lastAvailable;
@property(nonatomic) BOOL disposed;
@property(nonatomic, strong) id screenObserver;
@property(nonatomic, strong) id spaceObserver;
@property(nonatomic, strong) id appObserver;
- (void)handleMouseClick:(BOOL)rightClick;
@end

static NSScreen *findNotchedScreen(void) {
    if (@available(macOS 12.0, *)) {
        for (NSScreen *screen in NSScreen.screens) {
            if (screen.safeAreaInsets.top > 0 && screen.auxiliaryTopLeftArea.size.width > 0 &&
                screen.auxiliaryTopRightArea.size.width > 0) {
                return screen;
            }
        }
    }
    return nil;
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

static NSFont *counterFont(void) {
    return [NSFont monospacedDigitSystemFontOfSize:11.5 weight:NSFontWeightSemibold];
}

static NSDictionary<NSAttributedStringKey, id> *counterAttributes(void) {
    return @{
        NSFontAttributeName : counterFont(),
        NSForegroundColorAttributeName : [NSColor colorWithWhite:1.0 alpha:0.95],
    };
}

static void drawClowdyMark(NSRect rect, CGFloat alpha) {
    CGFloat side = MIN(rect.size.width, rect.size.height);
    CGFloat scale = side / 1024.0;
    CGFloat ox = NSMidX(rect) - 512.0 * scale;
    CGFloat oy = NSMidY(rect) - 512.0 * scale;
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

    // Orange diamond accent matching assets/icon-light.svg.
    NSPoint center = pt(641.7, 512.0);
    CGFloat dSize = side * 0.28;
    NSBezierPath *diamond = [NSBezierPath bezierPathWithRoundedRect:NSMakeRect(-dSize / 2, -dSize / 2, dSize, dSize)
                                                           xRadius:dSize * 0.22
                                                           yRadius:dSize * 0.22];
    NSAffineTransform *xf = [NSAffineTransform transform];
    [xf translateXBy:center.x yBy:center.y];
    [xf rotateByDegrees:45.0];
    [diamond transformUsingAffineTransform:xf];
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
    NSRect bounds = self.bounds;
    CGFloat w = bounds.size.width;
    CGFloat h = bounds.size.height;
    CGFloat re = notchEarRadius(h);
    CGFloat earW = MIN(re * kContinuousExtent, w / 3.0);
    CGFloat xr = w - earW;
    CGFloat maxBr = MAX(0.0, MIN((w - earW) / kContinuousExtent, (h - earW) / kContinuousExtent));
    CGFloat br = notchBottomRadius(h, maxBr);
    CGFloat botE = br * kContinuousExtent;

    // Continuous squircle corners matching macOS hardware notch geometry (`kCACornerCurveContinuous` spline).
    NSBezierPath *bg = [NSBezierPath bezierPath];
    [bg moveToPoint:NSMakePoint(0, 0)];
    [bg lineToPoint:NSMakePoint(0, h)];
    [bg lineToPoint:NSMakePoint(xr - botE, h)];
    if (br > 0.0) {
        auto botPt = ^NSPoint(CGFloat u, CGFloat v) {
          return NSMakePoint(xr - u * br, h - v * br);
        };
        [bg curveToPoint:botPt(0.6314938, 0.0749114)
            controlPoint1:botPt(1.0884932, 0.0)
            controlPoint2:botPt(0.8684069, 0.0)];
        [bg curveToPoint:botPt(0.0749114, 0.6314938)
            controlPoint1:botPt(0.3728239, 0.1690601)
            controlPoint2:botPt(0.1690601, 0.3728239)];
        [bg curveToPoint:NSMakePoint(xr, h - botE)
            controlPoint1:botPt(0.0, 0.8684069)
            controlPoint2:botPt(0.0, 1.0884932)];
    }
    [bg lineToPoint:NSMakePoint(xr, earW)];
    if (re > 0.0) {
        CGFloat topR = earW / kContinuousExtent;
        auto topPt = ^NSPoint(CGFloat u, CGFloat v) {
          return NSMakePoint(xr + u * topR, v * topR);
        };
        [bg curveToPoint:topPt(0.0749114, 0.6314938)
            controlPoint1:topPt(0.0, 1.0884932)
            controlPoint2:topPt(0.0, 0.8684069)];
        [bg curveToPoint:topPt(0.6314938, 0.0749114)
            controlPoint1:topPt(0.1690601, 0.3728239)
            controlPoint2:topPt(0.3728239, 0.1690601)];
        [bg curveToPoint:NSMakePoint(w, 0)
            controlPoint1:topPt(0.8684069, 0.0)
            controlPoint2:topPt(1.0884932, 0.0)];
    }
    [bg closePath];
    [[NSColor blackColor] setFill];
    [bg fill];

    CGFloat midY = h / 2.0;
    NSArray<ClowdyIndicatorItem *> *items = self.items;
    if (items.count == 0) {
        CGFloat markSize = 12.0;
        CGFloat x = kHiddenLeftOverlap + (w - kHiddenLeftOverlap - earW - markSize) / 2.0;
        drawClowdyMark(NSMakeRect(x, midY - markSize / 2.0, markSize, markSize), 0.72);
        return;
    }

    NSDictionary<NSAttributedStringKey, id> *attrs = counterAttributes();
    CGFloat x = kHiddenLeftOverlap + kInnerLeadingPad;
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
                                       configurationWithHierarchicalColor:[NSColor colorWithWhite:1.0 alpha:0.75]]];
                }
                pen = [pen imageWithSymbolConfiguration:cfg];
                NSRect penRect = NSMakeRect(x, midY - kPenSize / 2.0, kPenSize, kPenSize);
                [pen drawInRect:penRect fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1.0];
            }
            x += kPenSize + kDotTextGap;
        } else {
            NSBezierPath *dot = [NSBezierPath bezierPathWithOvalInRect:NSMakeRect(x, midY - kDotSize / 2.0, kDotSize, kDotSize)];
            [colorForIndicator(item.kind) setFill];
            [dot fill];
            x += kDotSize + kDotTextGap;
        }
        NSSize textSize = [item.text sizeWithAttributes:attrs];
        [item.text drawAtPoint:NSMakePoint(x, midY - textSize.height / 2.0) withAttributes:attrs];
        x += ceil(textSize.width);
        if (i + 1 < items.count) x += kItemGap;
    }
}
@end

@implementation ClowdyNotchController
- (instancetype)initWithEnv:(napi_env)env
                    onClick:(napi_ref)onClick
               onRightClick:(napi_ref)onRightClick
             onAvailability:(napi_ref)onAvailability {
    self = [super init];
    if (!self) return nil;
    _env = env;
    _onClickRef = onClick;
    _onRightClickRef = onRightClick;
    _onAvailabilityRef = onAvailability;

    ClowdyNotchWingView *view = [[ClowdyNotchWingView alloc] initWithFrame:NSMakeRect(0, 0, 40, 32)];
    view.controller = self;
    view.items = @[];
    _wingView = view;

    NSPanel *panel = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 40, 32)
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

- (CGFloat)measurePanelWidthForHeight:(CGFloat)height {
    CGFloat earW = notchEarWidth(height);
    NSArray<ClowdyIndicatorItem *> *items = self.wingView.items;
    if (items.count == 0) {
        return kHiddenLeftOverlap + 28.0 + earW;
    }
    NSDictionary<NSAttributedStringKey, id> *attrs = counterAttributes();
    CGFloat contentW = kInnerLeadingPad;
    for (NSUInteger i = 0; i < items.count; i++) {
        ClowdyIndicatorItem *item = items[i];
        contentW += (item.kind == ClowdyIndicatorDrafts ? kPenSize : kDotSize) + kDotTextGap;
        contentW += ceil([item.text sizeWithAttributes:attrs].width);
        if (i + 1 < items.count) contentW += kItemGap;
    }
    contentW += kInnerTrailingPad;
    return kHiddenLeftOverlap + contentW + earW;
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

    if (!available || !self.visibleRequested || ![NSMenu menuBarVisible]) {
        [self.panel orderOut:nil];
        return;
    }
    if (@available(macOS 12.0, *)) {
        CGFloat notchMaxX = NSMinX(screen.auxiliaryTopRightArea);
        CGFloat notchHeight = screen.safeAreaInsets.top;
        CGFloat screenMaxY = NSMaxY(screen.frame);
        CGFloat totalW = [self measurePanelWidthForHeight:notchHeight];
        NSRect frame = NSMakeRect(notchMaxX - kHiddenLeftOverlap, screenMaxY - notchHeight, totalW, notchHeight);
        if (!NSEqualRects(self.panel.frame, frame)) {
            [self.panel setFrame:frame display:YES];
            self.wingView.frame = NSMakeRect(0, 0, totalW, notchHeight);
            [self.wingView setNeedsDisplay:YES];
        }
        [self.panel orderFrontRegardless];
    }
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

- (void)handleMouseClick:(BOOL)rightClick {
    if (self.disposed || !self.env) return;
    napi_ref ref = rightClick ? self.onRightClickRef : self.onClickRef;
    if (!ref) return;

    NSRect frame = self.panel.frame;
    NSScreen *primary = NSScreen.screens.firstObject;
    CGFloat primaryHeight = primary ? primary.frame.size.height : frame.origin.y + frame.size.height;
    CGFloat electronX = frame.origin.x + kHiddenLeftOverlap;
    CGFloat electronY = primaryHeight - NSMaxY(frame);
    CGFloat electronW = MAX(1.0, frame.size.width - kHiddenLeftOverlap - notchEarWidth(frame.size.height));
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
        if (self.onAvailabilityRef) napi_delete_reference(self.env, self.onAvailabilityRef);
    }
    self.onClickRef = nullptr;
    self.onRightClickRef = nullptr;
    self.onAvailabilityRef = nullptr;
    self.env = nullptr;
}
@end

static NSString *readStringProp(napi_env env, napi_value obj, const char *name) {
    napi_value val;
    if (napi_get_named_property(env, obj, name, &val) != napi_ok) return @"";
    size_t len = 0;
    if (napi_get_value_string_utf8(env, val, nullptr, 0, &len) != napi_ok) return @"";
    NSMutableData *buf = [NSMutableData dataWithLength:len + 1];
    napi_get_value_string_utf8(env, val, (char *)buf.mutableBytes, len + 1, &len);
    return [NSString stringWithUTF8String:(const char *)buf.bytes] ?: @"";
}

static napi_value updateWing(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    void *data = nullptr;
    napi_get_cb_info(env, info, &argc, args, nullptr, &data);
    ClowdyNotchController *controller = (__bridge ClowdyNotchController *)data;
    if (!controller || controller.disposed || argc < 1) return nullptr;

    napi_value payload = args[0];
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
                item.text = num > 99 ? @"99+" : [NSString stringWithFormat:@"%lld", num];
                [items addObject:item];
            }
        }
    }
    [controller updateVisible:visible items:items];
    return nullptr;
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
    napi_ref onAvailability = optionalCallbackRef(env, args[0], "onAvailabilityChange");

    ClowdyNotchController *controller = [[ClowdyNotchController alloc] initWithEnv:env
                                                                          onClick:onClick
                                                                     onRightClick:onRightClick
                                                                   onAvailability:onAvailability];
    void *owned = (__bridge_retained void *)controller;
    void *updateData = (__bridge_retained void *)controller;
    void *disposeData = (__bridge_retained void *)controller;
    napi_value result, updateFn, disposeFn;
    napi_create_object(env, &result);
    napi_create_function(env, "update", NAPI_AUTO_LENGTH, updateWing, updateData, &updateFn);
    napi_create_function(env, "dispose", NAPI_AUTO_LENGTH, disposeWing, disposeData, &disposeFn);
    napi_set_named_property(env, result, "update", updateFn);
    napi_set_named_property(env, result, "dispose", disposeFn);
    napi_add_finalizer(env, updateFn, updateData, releaseHandle, nullptr, nullptr);
    napi_add_finalizer(env, disposeFn, disposeData, releaseHandle, nullptr, nullptr);
    napi_add_finalizer(env, result, owned, releaseController, nullptr, nullptr);
    return result;
}

NAPI_MODULE_INIT() {
    napi_value hasFn, createFn;
    napi_create_function(env, "hasNotch", NAPI_AUTO_LENGTH, hasNotch, nullptr, &hasFn);
    napi_create_function(env, "create", NAPI_AUTO_LENGTH, createWing, nullptr, &createFn);
    napi_set_named_property(env, exports, "hasNotch", hasFn);
    napi_set_named_property(env, exports, "create", createFn);
    return exports;
}
