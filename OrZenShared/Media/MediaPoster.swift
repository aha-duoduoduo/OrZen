import AVFoundation
import ImageIO
import PDFKit
import UniformTypeIdentifiers

enum MediaPoster {
    private static let maxPixels: CGFloat = 1600

    static func video(_ url: URL, noteKey: String) async throws -> Data {
        let asset = AVURLAsset(url: url)
        let seconds = try await asset.load(.duration).seconds
        ImageStore.shared.setNote(seconds, for: noteKey)
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: maxPixels, height: maxPixels)
        generator.requestedTimeToleranceAfter = CMTime(seconds: 1, preferredTimescale: 600)
        let time = CMTime(seconds: min(0.5, seconds / 2), preferredTimescale: 600)
        let (image, _) = try await generator.image(at: time)
        return try jpeg(image)
    }

    static func thumbnail(_ file: URL) async -> (image: CGImage?, seconds: Double?) {
        let asset = AVURLAsset(url: file)
        let seconds = try? await asset.load(.duration).seconds
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 240, height: 240)
        let time = CMTime(seconds: min(0.5, (seconds ?? 0) / 2), preferredTimescale: 600)
        return (try? await generator.image(at: time).image, seconds)
    }

    static func pdf(_ url: URL, noteKey: String) throws -> Data {
        guard let document = PDFDocument(url: url), let page = document.page(at: 0) else { throw CocoaError(.fileReadCorruptFile) }
        ImageStore.shared.setNote(Double(document.pageCount), for: noteKey)
        let box = page.bounds(for: .cropBox)
        let scale = min(2, 480 / max(box.width, box.height))
        let width = Int(box.width * scale), height = Int(box.height * scale)
        guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        context.scaleBy(x: scale, y: scale)
        page.draw(with: .cropBox, to: context)
        guard let image = context.makeImage() else { throw CocoaError(.fileReadCorruptFile) }
        return try jpeg(image)
    }

    private static func jpeg(_ image: CGImage) throws -> Data {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { throw CocoaError(.fileWriteUnknown) }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw CocoaError(.fileWriteUnknown) }
        return data as Data
    }
}
