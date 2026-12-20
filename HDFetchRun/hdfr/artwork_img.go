package main

// Wide artwork rendering for TVmaze backgrounds and poster fallbacks.
//
// TVmaze show posters are 2:3 portraits (210x295 medium), which only fill a
// narrow strip of HDFR's 272x128 (16:9-ish) grid cards. The /shows/:id/images
// endpoint usually has a 16:9 "background" too. We prefer that, resize it
// server-side to 480x270 JPEG in a background lookup (the old webview decodes
// a 2MP image per card slowly), and when a show has no background we compose
// a 480x270 card from the poster: a blurred, darkened 16:9 crop behind a sharp
// centred poster. Every cached artwork therefore has the same landscape shape.

import (
	"bytes"
	"image"
	"image/draw"
	"image/jpeg"
	_ "image/png"
)

const (
	artW   = 480
	artH   = 270
	artGen = 2 // bump when cached artwork shape/quality changes
)

func decodeArtImage(data []byte) (image.Image, error) {
	img, _, err := image.Decode(bytes.NewReader(data))
	return img, err
}

func artToRGBA(src image.Image) *image.RGBA {
	b := src.Bounds()
	dst := image.NewRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	draw.Draw(dst, dst.Bounds(), src, b.Min, draw.Src)
	return dst
}

// areaScale box-filters the crop rectangle of src down to dstW x dstH.
func areaScale(src *image.RGBA, crop image.Rectangle, dstW, dstH int) *image.RGBA {
	crop = crop.Intersect(src.Bounds())
	if crop.Empty() {
		crop = src.Bounds()
	}
	dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	for y := 0; y < dstH; y++ {
		sy0 := crop.Min.Y + y*crop.Dy()/dstH
		sy1 := crop.Min.Y + (y+1)*crop.Dy()/dstH
		if sy1 <= sy0 {
			sy1 = sy0 + 1
		}
		if sy1 > crop.Max.Y {
			sy1 = crop.Max.Y
		}
		for x := 0; x < dstW; x++ {
			sx0 := crop.Min.X + x*crop.Dx()/dstW
			sx1 := crop.Min.X + (x+1)*crop.Dx()/dstW
			if sx1 <= sx0 {
				sx1 = sx0 + 1
			}
			if sx1 > crop.Max.X {
				sx1 = crop.Max.X
			}
			var r, g, b, a, n uint32
			for sy := sy0; sy < sy1; sy++ {
				off := sy*src.Stride + sx0*4
				for sx := sx0; sx < sx1; sx++ {
					r += uint32(src.Pix[off])
					g += uint32(src.Pix[off+1])
					b += uint32(src.Pix[off+2])
					a += uint32(src.Pix[off+3])
					off += 4
					n++
				}
			}
			if n == 0 {
				n = 1
			}
			di := y*dst.Stride + x*4
			dst.Pix[di] = uint8(r / n)
			dst.Pix[di+1] = uint8(g / n)
			dst.Pix[di+2] = uint8(b / n)
			dst.Pix[di+3] = uint8(a / n)
		}
	}
	return dst
}

func crop16x9(src *image.RGBA) image.Rectangle {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return b
	}
	want := float64(artW) / float64(artH)
	if float64(w)/float64(h) > want {
		nw := int(float64(h)*want + 0.5)
		if nw < 1 {
			nw = w
		}
		x0 := b.Min.X + (w-nw)/2
		return image.Rect(x0, b.Min.Y, x0+nw, b.Max.Y)
	}
	nh := int(float64(w)/want + 0.5)
	if nh < 1 {
		nh = h
	}
	y0 := b.Min.Y + (h-nh)/2
	return image.Rect(b.Min.X, y0, b.Max.X, y0+nh)
}

func bilinearUpscale(src *image.RGBA, dstW, dstH int) *image.RGBA {
	sw, sh := src.Bounds().Dx(), src.Bounds().Dy()
	dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	for y := 0; y < dstH; y++ {
		fy := (float64(y)+0.5)*float64(sh)/float64(dstH) - 0.5
		y0 := int(fy)
		if y0 < 0 {
			y0 = 0
		}
		y1 := y0 + 1
		if y1 >= sh {
			y1 = sh - 1
		}
		wy := fy - float64(y0)
		if wy < 0 {
			wy = 0
		}
		for x := 0; x < dstW; x++ {
			fx := (float64(x)+0.5)*float64(sw)/float64(dstW) - 0.5
			x0 := int(fx)
			if x0 < 0 {
				x0 = 0
			}
			x1 := x0 + 1
			if x1 >= sw {
				x1 = sw - 1
			}
			wx := fx - float64(x0)
			if wx < 0 {
				wx = 0
			}
			o00 := y0*src.Stride + x0*4
			o10 := y0*src.Stride + x1*4
			o01 := y1*src.Stride + x0*4
			o11 := y1*src.Stride + x1*4
			di := y*dst.Stride + x*4
			for c := 0; c < 4; c++ {
				top := float64(src.Pix[o00+c])*(1-wx) + float64(src.Pix[o10+c])*wx
				bot := float64(src.Pix[o01+c])*(1-wx) + float64(src.Pix[o11+c])*wx
				v := top*(1-wy) + bot*wy
				if v < 0 {
					v = 0
				}
				if v > 255 {
					v = 255
				}
				dst.Pix[di+c] = uint8(v + 0.5)
			}
		}
	}
	return dst
}

func encodeWideJPEG(img *image.RGBA) ([]byte, error) {
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 82}); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// renderBackgroundJPEG centre-crops a landscape TVmaze background to 16:9 and
// scales it to the cached card size.
func renderBackgroundJPEG(data []byte) ([]byte, error) {
	src, err := decodeArtImage(data)
	if err != nil {
		return nil, err
	}
	rgba := artToRGBA(src)
	out := areaScale(rgba, crop16x9(rgba), artW, artH)
	return encodeWideJPEG(out)
}

// renderPosterJPEG builds a 480x270 card from a portrait poster: a blurred,
// darkened version of its 16:9 crop fills the card and a sharp poster sits in
// the middle, so there are no empty side bars and no portrait cropping.
func renderPosterJPEG(data []byte) ([]byte, error) {
	src, err := decodeArtImage(data)
	if err != nil {
		return nil, err
	}
	rgba := artToRGBA(src)
	tiny := areaScale(rgba, crop16x9(rgba), 48, 27)
	bg := bilinearUpscale(tiny, artW, artH)
	// darken backdrop so the poster stands out
	for i := 0; i < len(bg.Pix); i += 4 {
		bg.Pix[i] = uint8(int(bg.Pix[i]) * 45 / 100)
		bg.Pix[i+1] = uint8(int(bg.Pix[i+1]) * 45 / 100)
		bg.Pix[i+2] = uint8(int(bg.Pix[i+2]) * 45 / 100)
		bg.Pix[i+3] = 255
	}
	sw, sh := rgba.Bounds().Dx(), rgba.Bounds().Dy()
	margin := 8
	maxW, maxH := artW-2*margin, artH-2*margin
	dw, dh := maxW, maxH
	if sw*maxH < sh*maxW {
		dw = sw * maxH / sh
	} else {
		dh = sh * maxW / sw
	}
	if dw < 1 {
		dw = 1
	}
	if dh < 1 {
		dh = 1
	}
	poster := areaScale(rgba, rgba.Bounds(), dw, dh)
	px := (artW - dw) / 2
	py := (artH - dh) / 2
	// subtle dark frame around the poster
	for y := py - 2; y < py+dh+2; y++ {
		if y < 0 || y >= artH {
			continue
		}
		for x := px - 2; x < px+dw+2; x++ {
			if x < 0 || x >= artW {
				continue
			}
			off := y*bg.Stride + x*4
			bg.Pix[off] = uint8(int(bg.Pix[off]) * 60 / 100)
			bg.Pix[off+1] = uint8(int(bg.Pix[off+1]) * 60 / 100)
			bg.Pix[off+2] = uint8(int(bg.Pix[off+2]) * 60 / 100)
		}
	}
	for y := 0; y < dh; y++ {
		doff := (py+y)*bg.Stride + px*4
		soff := y * poster.Stride
		copy(bg.Pix[doff:doff+dw*4], poster.Pix[soff:soff+dw*4])
	}
	return encodeWideJPEG(bg)
}
