// The other end of scripts/tunnel-throughput.sh: "source <addr> <MB>" sends MB megabytes to each
// connection once it says anything; "fetch <addr> <MB>" says hello, reads them and prints Mbit/s.
package main

import (
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"time"
)

func main() {
	mb, _ := strconv.Atoi(os.Args[3])
	size := int64(mb) << 20
	switch os.Args[1] {
	case "source":
		l, err := net.Listen("tcp", os.Args[2])
		if err != nil {
			panic(err)
		}
		chunk := make([]byte, 64<<10)
		for {
			c, err := l.Accept()
			if err != nil {
				panic(err)
			}
			go func() {
				defer c.Close()
				one := make([]byte, 16)
				if _, err := c.Read(one); err != nil {
					return
				}
				for sent := int64(0); sent < size; sent += int64(len(chunk)) {
					if _, err := c.Write(chunk); err != nil {
						return
					}
				}
			}()
		}
	case "fetch":
		started := time.Now()
		c, err := net.DialTimeout("tcp", os.Args[2], 10*time.Second)
		if err != nil {
			fmt.Println("error", err)
			os.Exit(1)
		}
		c.SetDeadline(time.Now().Add(180 * time.Second))
		c.Write([]byte("hello"))
		n, err := io.CopyN(io.Discard, c, size)
		took := time.Since(started).Seconds()
		if err != nil {
			fmt.Printf("error after %d bytes %.1fs: %v\n", n, took, err)
			os.Exit(1)
		}
		fmt.Printf("%.2f s %.1f Mbit/s\n", took, float64(n)*8/took/1e6)
	}
}
